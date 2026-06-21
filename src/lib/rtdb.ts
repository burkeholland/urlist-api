import { getDb } from './cosmos.js';
import type { ListRecord, LinkWithId, ListWithLinks } from 'urlist-shared';
import { encodeSlugForKey, validateSlugFormat } from 'urlist-shared';
import { log } from './logger.js';

export async function getList(listId: string): Promise<ListRecord | null> {
  const { resource } = await getDb()
    .container('lists')
    .item(listId, listId)
    .read<ListRecord & { id: string }>();
  if (!resource) return null;
  const { id: _, ...record } = resource;
  return record as ListRecord;
}

export async function getLinks(listId: string): Promise<LinkWithId[]> {
  const { resources } = await getDb()
    .container('links')
    .items.query<{ id: string; listId: string; url: string; position: number; pinned: boolean | undefined; ogTitle: string | null; ogDescription: string | null; ogImage: string | null; ogSiteName: string | null; createdAt: number }>({
      query: 'SELECT * FROM c WHERE c.listId = @listId ORDER BY c.position ASC',
      parameters: [{ name: '@listId', value: listId }],
    })
    .fetchAll();

  const links = resources.map(({ listId: _listId, ...link }) => ({
    ...link,
    pinned: link.pinned ?? false,
  }) as LinkWithId);

  return links.sort((a, b) => Number(b.pinned) - Number(a.pinned));
}

export async function getListWithLinks(listId: string): Promise<ListWithLinks | null> {
  const list = await getList(listId);
  if (!list) return null;

  const links = await getLinks(listId);
  return { listId, ...list, links };
}

export async function resolveSlug(slug: string): Promise<string | null> {
  const key = encodeSlugForKey(slug);
  const { resource } = await getDb()
    .container('slugs')
    .item(key, key)
    .read<{ id: string; slug: string; listId: string }>();
  return resource?.listId ?? null;
}

export async function isSlugAvailable(slug: string): Promise<boolean> {
  const listId = await resolveSlug(slug);
  return listId === null;
}

export async function reserveSlug(slug: string, listId: string): Promise<boolean> {
  const validation = validateSlugFormat(slug);
  if (!validation.valid) {
    throw new Error(`Invalid slug format: ${validation.error}`);
  }

  const key = encodeSlugForKey(slug);
  try {
    await getDb().container('slugs').items.create({ id: key, slug: key, listId });
    return true;
  } catch (err: unknown) {
    if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 409) {
      return false;
    }
    throw err;
  }
}

export async function deleteSlug(slug: string): Promise<void> {
  const key = encodeSlugForKey(slug);
  try {
    await getDb().container('slugs').item(key, key).delete();
  } catch (err) {
    log({ level: 'warn', message: 'Failed to delete slug during compensation', service: 'rtdb', data: { slug, error: String(err) } });
  }
}

export async function cleanupFailedPublish(params: {
  listId: string;
  slug: string;
  ownerId: string | null;
}): Promise<void> {
  const { listId, slug, ownerId } = params;
  const db = getDb();

  try {
    const { resources: links } = await db.container('links').items
      .query<{ id: string; listId: string }>({
        query: 'SELECT c.id, c.listId FROM c WHERE c.listId = @listId',
        parameters: [{ name: '@listId', value: listId }],
      })
      .fetchAll();
    await Promise.all(links.map((l) => db.container('links').item(l.id, listId).delete()));
  } catch (err) {
    log({ level: 'warn', message: 'Compensation: failed to delete links', service: 'rtdb', data: { listId, error: String(err) } });
  }

  if (ownerId) {
    const userListId = ownerId + '_' + listId;
    await db.container('userLists').item(userListId, ownerId).delete().catch(() => {});
  }

  await db.container('lists').item(listId, listId).delete().catch(() => {});
  await deleteSlug(slug);
}

export async function createList(params: {
  listId: string;
  slug: string;
  description: string;
  ownerId: string | null;
  links: { id: string; url: string; position: number; pinned: boolean; ogTitle: string | null; ogDescription: string | null; ogImage: string | null; ogSiteName: string | null }[];
}): Promise<void> {
  const { listId, slug, description, ownerId, links } = params;
  const now = Date.now();
  const db = getDb();

  await db.container('lists').items.create({
    id: listId,
    slug,
    description,
    ownerId,
    createdAt: now,
    updatedAt: now,
  });

  const linkContainer = db.container('links');
  await Promise.all(
    links.map((link) =>
      linkContainer.items.create({
        id: link.id,
        listId,
        url: link.url,
        position: link.position,
        pinned: link.pinned,
        ogTitle: link.ogTitle,
        ogDescription: link.ogDescription,
        ogImage: link.ogImage,
        ogSiteName: link.ogSiteName,
        createdAt: now,
      }),
    ),
  );

  if (ownerId) {
    await db.container('userLists').items.create({
      id: ownerId + '_' + listId,
      uid: ownerId,
      listId,
    });
  }
}

export async function updateList(params: {
  listId: string;
  description?: string;
  links?: { id: string; url: string; position: number; pinned: boolean; ogTitle: string | null; ogDescription: string | null; ogImage: string | null; ogSiteName: string | null }[];
}): Promise<number> {
  const { listId, description, links } = params;
  const now = Date.now();
  const db = getDb();

  const patchOps: { op: 'set'; path: string; value: unknown }[] = [
    { op: 'set', path: '/updatedAt', value: now },
  ];
  if (description !== undefined) {
    patchOps.push({ op: 'set', path: '/description', value: description });
  }
  await db.container('lists').item(listId, listId).patch(patchOps);

  if (links !== undefined) {
    const linkContainer = db.container('links');

    const { resources: existing } = await linkContainer.items
      .query<{ id: string; listId: string }>({
        query: 'SELECT c.id, c.listId FROM c WHERE c.listId = @listId',
        parameters: [{ name: '@listId', value: listId }],
      })
      .fetchAll();

    const newIds = new Set(links.map((l) => l.id));

    await Promise.all(
      links.map((link) =>
        linkContainer.items.upsert({
          id: link.id,
          listId,
          url: link.url,
          position: link.position,
          pinned: link.pinned,
          ogTitle: link.ogTitle,
          ogDescription: link.ogDescription,
          ogImage: link.ogImage,
          ogSiteName: link.ogSiteName,
          createdAt: now,
        }),
      ),
    );

    const toDelete = existing.filter((l) => !newIds.has(l.id));
    await Promise.all(toDelete.map((l) => linkContainer.item(l.id, listId).delete()));
  }

  return now;
}

export async function deleteList(params: {
  listId: string;
  slug: string;
  ownerId: string;
}): Promise<void> {
  const { listId, slug, ownerId } = params;
  const encodedSlug = encodeSlugForKey(slug);
  const db = getDb();

  await db.container('lists').item(listId, listId).delete().catch((err) => {
    log({ level: 'warn', message: 'Failed to delete list record', service: 'rtdb', data: { listId, error: String(err) } });
  });

  await db.container('slugs').item(encodedSlug, encodedSlug).delete().catch((err) => {
    log({ level: 'warn', message: 'Failed to delete slug', service: 'rtdb', data: { slug, error: String(err) } });
  });

  const { resources: existingLinks } = await db
    .container('links')
    .items.query<{ id: string; listId: string }>({
      query: 'SELECT c.id, c.listId FROM c WHERE c.listId = @listId',
      parameters: [{ name: '@listId', value: listId }],
    })
    .fetchAll();
  await Promise.all(existingLinks.map((l) => db.container('links').item(l.id, listId).delete()));

  const userListId = ownerId + '_' + listId;
  await db.container('userLists').item(userListId, ownerId).delete().catch((err) => {
    log({ level: 'warn', message: 'Failed to delete user-list association', service: 'rtdb', data: { userListId, error: String(err) } });
  });
}

export async function getUserListIds(uid: string): Promise<string[]> {
  const { resources } = await getDb()
    .container('userLists')
    .items.query<{ listId: string }>({
      query: 'SELECT c.listId FROM c WHERE c.uid = @uid',
      parameters: [{ name: '@uid', value: uid }],
    })
    .fetchAll();

  return resources.map((r) => r.listId);
}

export async function getListsWithLinks(listIds: string[]): Promise<ListWithLinks[]> {
  if (listIds.length === 0) return [];

  const db = getDb();

  const { resources: lists } = await db.container('lists').items
    .query<ListRecord & { id: string }>({
      query: `SELECT * FROM c WHERE c.id IN (${listIds.map((_, i) => `@id${i}`).join(',')})`,
      parameters: listIds.map((id, i) => ({ name: `@id${i}`, value: id })),
    })
    .fetchAll();

  const { resources: allLinks } = await db.container('links').items
    .query<{ id: string; listId: string; url: string; position: number; ogTitle: string | null; ogDescription: string | null; ogImage: string | null; ogSiteName: string | null; createdAt: number }>({
      query: `SELECT * FROM c WHERE c.listId IN (${listIds.map((_, i) => `@id${i}`).join(',')}) ORDER BY c.position ASC`,
      parameters: listIds.map((id, i) => ({ name: `@id${i}`, value: id })),
    })
    .fetchAll();

  const linksByListId = new Map<string, LinkWithId[]>();
  for (const { listId: _listId, ...link } of allLinks) {
    const links = linksByListId.get(_listId) ?? [];
    links.push(link as LinkWithId);
    linksByListId.set(_listId, links);
  }

  return lists.map((list) => {
    const { id, ...record } = list;
    return {
      listId: id,
      ...record,
      links: linksByListId.get(id) ?? [],
    } as ListWithLinks;
  });
}

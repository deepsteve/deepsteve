// Secondary project lists: a project is in the main list, one secondary list, or Archived,
// and never in two. Driven over REST against the isolated test daemon.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const { httpGet, httpPost, httpDelete, BASE_URL, AUTH_TOKEN } = require('../helpers/ws-client');

const authHeaders = AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {};
const send = async (method, path, body) => {
  const r = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: r.status, body: await r.json() };
};

describe('Secondary project lists', () => {
  const id = 'list-test-' + Math.random().toString(36).slice(2, 8);
  let a;
  let b;
  const read = async () => {
    const { contexts, lists } = await httpGet('/api/contexts');
    const { archived, listId } = contexts.find(c => c.id === id);
    return { archived, listId, lists };
  };
  const place = async () => { const { archived, listId } = await read(); return { archived, listId }; };

  before(async () => {
    await httpPost('/api/contexts', { id, name: 'List Test', dirs: ['/tmp'] });
    a = (await send('POST', '/api/context-lists', { name: ' Someday ' })).body.list;
    b = (await send('POST', '/api/context-lists', { name: 'Clients' })).body.list;
  });
  after(async () => {
    await httpDelete(`/api/contexts/${id}`);
    for (const l of [a, b]) await send('DELETE', `/api/context-lists/${l.id}`);
  });

  it('creates lists in order and serves them beside the projects', async () => {
    const { lists } = await read();
    assert.deepStrictEqual(lists.filter(l => l.id === a.id || l.id === b.id),
      [{ id: a.id, name: 'Someday' }, { id: b.id, name: 'Clients' }]);
    assert.deepStrictEqual(await place(), { archived: false, listId: null }, 'a new project is in the main list');
    assert.strictEqual((await send('POST', '/api/context-lists', { name: '  ' })).status, 400);
  });

  it('keeps a project in exactly one place, whichever way it moves', async () => {
    const move = (listId) => send('POST', `/api/contexts/${id}/list`, { listId });
    const archive = (archived) => send('POST', `/api/contexts/${id}/archive`, { archived });

    await move(a.id);
    assert.deepStrictEqual(await place(), { archived: false, listId: a.id });
    await move(b.id);
    assert.deepStrictEqual(await place(), { archived: false, listId: b.id });
    await archive(false);
    assert.deepStrictEqual(await place(), { archived: false, listId: b.id }, 'unarchiving one that is not archived');
    await archive(true);
    assert.deepStrictEqual(await place(), { archived: true, listId: null }, 'archiving takes it out of its list');
    await move(a.id);
    assert.deepStrictEqual(await place(), { archived: false, listId: a.id }, 'a list takes it out of Archived');
    await archive(true);
    await archive(false);
    assert.deepStrictEqual(await place(), { archived: false, listId: null }, 'unarchiving lands in the main list');
    await move(a.id);
    await move(null);
    assert.deepStrictEqual(await place(), { archived: false, listId: null });
  });

  it('a name/dirs edit cannot move a project', async () => {
    await send('POST', `/api/contexts/${id}/list`, { listId: a.id });
    await httpPost('/api/contexts', { id, name: 'List Test 2', dirs: ['/tmp'], listId: b.id });
    assert.deepStrictEqual(await place(), { archived: false, listId: a.id });
  });

  it('refuses a list that does not exist, and a move that names none', async () => {
    assert.strictEqual((await send('POST', `/api/contexts/${id}/list`, { listId: 'nope' })).status, 400);
    assert.strictEqual((await send('POST', `/api/contexts/${id}/list`, {})).status, 400);
    assert.strictEqual((await send('POST', '/api/contexts/no-such-id/list', { listId: a.id })).status, 404);
    assert.deepStrictEqual(await place(), { archived: false, listId: a.id });
  });

  it('renames a list, and deletes one only once it is empty', async () => {
    assert.strictEqual((await send('POST', `/api/context-lists/${a.id}`, { name: 'Later' })).status, 200);
    assert.strictEqual((await read()).lists.find(l => l.id === a.id).name, 'Later');

    const refused = await send('DELETE', `/api/context-lists/${a.id}`);
    assert.strictEqual(refused.status, 409);
    assert.match(refused.body.error, /Later/);
    assert.deepStrictEqual(await place(), { archived: false, listId: a.id }, 'nothing moved');

    await send('POST', `/api/contexts/${id}/list`, { listId: null });
    assert.strictEqual((await send('DELETE', `/api/context-lists/${a.id}`)).status, 200);
    assert.ok(!(await read()).lists.some(l => l.id === a.id));
    assert.strictEqual((await send('DELETE', `/api/context-lists/${a.id}`)).status, 404);
  });
});

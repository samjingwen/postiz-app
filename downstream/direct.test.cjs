// AGPL-3.0-only. Disposable, offline tests for the direct upload branch.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { createRequire } = require('node:module');
const { test, before, after } = require('node:test');

assert.equal(process.getuid(), 65534);
assert.deepEqual(Object.keys(os.networkInterfaces()), ['lo']);
assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').length, 1);
assert.equal(process.env.DATABASE_URL, 'postgresql://postgres@127.0.0.1:5432/postgres');
assert.equal(process.env.POSTIZ_DIRECT_V1, undefined);
const root = '/tmp/release';
fs.mkdirSync(root);
fs.symlinkSync('/app/node_modules', `${root}/node_modules`);
fs.copyFileSync('/app/tsconfig.base.json', `${root}/tsconfig.base.json`);
for (const dir of [
  'client',
  'store',
  'libraries',
  'apps/backend/src',
  'apps/frontend/src',
  'apps/orchestrator/src',
]) {
  fs.cpSync(`/fixture/${dir}`, `${root}/${dir}`, { recursive: true });
}
process.chdir(root);
const load = createRequire(`${root}/test.cjs`);
const paths = {
  ...load('./tsconfig.base.json').compilerOptions.paths,
  '@prisma/client': ['client'],
  '@postiz/delivery-store': ['store'],
};
if (process.argv.includes('--check')) {
  const ts = load('typescript');
  const group = process.argv.at(-1);
  const files = JSON.parse(fs.readFileSync('/fixture/changed.json', 'utf8')).filter(
    (file) => file.startsWith('apps/frontend/') === (group === 'frontend')
  );
  const config = ts.parseJsonConfigFileContent(
    {
      compilerOptions: {
        ...load('./tsconfig.base.json').compilerOptions,
        paths,
        jsx: 'react-jsx',
        types: ['node'],
        module: 'commonjs',
        target: 'es2017',
        resolveJsonModule: true,
        noEmit: true,
        incremental: false,
      },
      files,
      include: group === 'frontend' ? ['apps/frontend/src/**/*.d.ts'] : [],
    },
    ts.sys,
    root
  );
  const program = ts.createProgram(config.fileNames, config.options);
  const errors = [...config.errors, ...program.getOptionsDiagnostics()];
  for (const path of config.fileNames) {
    const file = program.getSourceFile(path);
    assert.ok(file, path);
    errors.push(...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file));
  }
  console.log(`Postiz ${group}: ${files.length} files, ${errors.length} diagnostics`);
  if (errors.length)
    console.error(
      ts.formatDiagnostics(errors, {
        getCurrentDirectory: () => root,
        getCanonicalFileName: (name) => name,
        getNewLine: () => '\n',
      })
    );
  process.exit(errors.length > 0 ? 1 : 0);
}
// The upstream alias is for TypeScript declarations only.
delete paths['@langchain/langgraph/prebuilt'];
load('ts-node').register({
  project: `${root}/tsconfig.base.json`,
  transpileOnly: true,
  compilerOptions: { module: 'commonjs', jsx: 'react-jsx' },
});
load('tsconfig-paths').register({ baseUrl: root, paths });
load('reflect-metadata');
const lib = '@gitroom/nestjs-libraries';
const { PrismaService } = load(`${lib}/database/prisma/prisma.service`);
const { DirectDelivery } = load(`${lib}/database/prisma/posts/direct`);
const { DirectClaims } = load(`${lib}/database/prisma/posts/direct.claims`);
const { DirectAttempt } = load(`${lib}/database/prisma/posts/direct.attempt`);
const { MetaTransport, uploadSession } = load(`${lib}/integrations/social/meta.direct.transport`);
const { DirectRepository } = load(`${lib}/database/prisma/posts/direct.repository`);
const { DirectAccess } = load(`${lib}/integrations/direct.access`);
const { IntegrationRepository } = load(`${lib}/database/prisma/integrations/integration.repository`);
const { EncryptionService } = load(`${lib}/services/encryption.service`);
const { RefreshIntegrationService } = load(`${lib}/integrations/refresh.integration.service`);
const { withSnapshot } = load(`${lib}/database/prisma/posts/direct.snapshot`);
const { sha } = load(`${lib}/database/prisma/posts/direct.approval`);
const { PostsService } = load(`${lib}/database/prisma/posts/posts.service`);
const { PostsRepository } = load(`${lib}/database/prisma/posts/posts.repository`);
const { OrganizationRepository } = load(`${lib}/database/prisma/organizations/organization.repository`);
const { OrganizationService } = load(`${lib}/database/prisma/organizations/organization.service`);
const { PostsController } = load('@gitroom/backend/api/routes/posts.controller');
const { PublicIntegrationsController } = load(
  '@gitroom/backend/public-api/routes/v1/public.integrations.controller'
);
const { PostActivity } = load('@gitroom/orchestrator/activities/post.activity');
const { FacebookProvider } = load(`${lib}/integrations/social/facebook.provider`);
const { InstagramProvider } = load(`${lib}/integrations/social/instagram.provider`);
const db = new PrismaService();
process.env.POSTIZ_DIRECT_LEDGER = 'v1';
const claims = new DirectClaims();
const syntheticBooking = {
  draft: 'recovery',
  original: sha('history'),
  asset: sha('previous cut'),
  revision: sha('previous decision'),
  platform: 'facebook',
  workspace: 'lab',
  connection: 'secondary',
  native: '90009',
  format: 'reel',
  transport: 'hosted',
};
if (process.argv.includes('--recovery')) {
  test('official schema startup preserves independent uncertain claims and legacy posts', async () => {
    assert.equal((await claims.owner(syntheticBooking)).phase, 'uncertain');
    assert.ok((await db.post.count()) > 0);
    await claims.onModuleDestroy();
    await db.$disconnect();
  });
  return;
}
const direct = new DirectDelivery(new DirectRepository(db), { verify: async () => {} }, claims);
const pin = {
  workspace: 'lab',
  connection: 'fb',
  native: '90001',
  platform: 'facebook',
  account: 'page',
  format: 'reel',
  brand: 'example',
};
const ig = { ...pin, connection: 'ig', native: '90002', platform: 'instagram', account: 'business' };
const org = { id: 'lab' };
const channels = {
  getIntegrationById: (organizationId, id) =>
    db.integration.findFirst({ where: { organizationId, id } }),
};
const manager = {
  getSocialIntegration: (provider) =>
    provider === 'facebook' ? new FacebookProvider() : new InstagramProvider(),
};
const repository = new PostsRepository(...Array(6).fill({ model: db }), { decryptFields: (row) => row });
// Newer upstream revisions also inject organization link-preview preferences.
const organizations = new OrganizationService(new OrganizationRepository({ model: db }));
const service = new PostsService(direct, repository, manager, channels, ...Array(6), organizations);
const web = new PostsController(service);
const api = new PublicIntegrationsController(channels, service);
const activity = new PostActivity(service);
const file = {
  id: 'media',
  path: 'http://localhost:4200/uploads/2030/01/01/' + 'a'.repeat(32) + '.mp4',
};
const enable = (...allow) => {
  process.env.POSTIZ_DIRECT_V1 = JSON.stringify(allow);
};
const draft = (connection = 'fb') => ({
  type: 'draft',
  shortLink: false,
  tags: [],
  date: '2030-12-22T12:30:00Z',
  posts: [
    {
      integration: { id: connection },
      settings: { direct_upload: 'v1', post_type: 'post', made_with_ai: true },
      value: [{ content: 'Synthetic caption', image: [{ ...file }] }],
    },
  ],
});
const get = (id) => db.post.findUnique({ where: { id } });
const edit = (id, data) => db.post.update({ where: { id }, data });
const bytes = fs.readFileSync('/fixture/synthetic.mp4');
const storageKey = file.path.split('/uploads/')[1];
const vault = fs.mkdtempSync('/tmp/synthetic-');
process.env.POSTIZ_DIRECT_ROOT = vault;
process.env.POSTIZ_DIRECT_ORIGINS = 'http://localhost:4200,https://dashboard.example.invalid';
function replace(path, value) {
  if (fs.existsSync(path)) fs.unlinkSync(path);
  fs.writeFileSync(path, value, { flag: 'wx', mode: 0o400 });
}
async function approved() {
  enable(pin);
  const b = draft();
  b.date = new Date(Date.now() + 60000).toISOString();
  const [{ postId: id }] = await api.createPost(org, b);
  const row = await get(id);
  const settings = JSON.parse(row.settings);
  const grant = {
    ...pin,
    draft: id,
    transport: 'direct-v1',
    visibility: 'public',
    original: sha('original'),
    asset: sha(bytes),
    subtitles: sha('captions'),
    media: file.id,
    storageKey,
    bytes: bytes.length,
    durationMs: 4000,
    copy: sha(row.content),
    credit: 'Synthetic',
    settings,
    rights: sha('rights'),
    rightsUntil: Date.now() + 300000,
    publishAt: row.publishDate.getTime(),
    windowEnd: Date.now() + 180000,
    approvedAt: Date.now() - 2000,
    producer: 'creator',
    approvedBy: 'reviewer',
    approved: true,
    review: sha('review'),
    decision: sha('decision'),
  };
  const folder = `${vault}/${id}`;
  fs.mkdirSync(folder);
  const path = `${folder}/grant.json`,
    video = `${folder}/video.mp4`;
  const save = (change = {}) => replace(path, JSON.stringify({ ...grant, ...change }));
  save();
  replace(video, bytes);
  const stored = await db.media.findUnique({ where: { id: file.id } });
  const target = {
    id,
    destination: pin,
    media: file.id,
    settings,
    content: row.content,
    publishDate: row.publishDate,
  };
  return { id, row, grant, path, video, folder, save, target, stored };
}
before(async () => {
  await db.organization.create({ data: { id: org.id, name: 'Synthetic' } });
  for (const p of [pin, ig]) {
    await db.integration.create({
      data: {
        id: p.connection,
        organizationId: org.id,
        internalId: p.native,
        name: 'Sample',
        providerIdentifier: p.platform,
        type: 'social',
        token: 'SYNTHETIC_PRIVATE',
      },
    });
  }
  await db.media.create({
    data: { ...file, name: 'a'.repeat(32) + '.mp4', organizationId: org.id, type: 'video' },
  });
});
after(async () => {
  await claims.onModuleDestroy();
  await db.$disconnect();
});

test('disabled, malformed, ambiguous, wrong workspace or native destination', async () => {
  assert.deepEqual(await web.directFormats(org, 'fb'), []);
  await assert.rejects(api.createPost(org, draft()), /disabled/);
  process.env.POSTIZ_DIRECT_V1 = 'bad';
  await assert.rejects(web.createPost(org, draft()), /disabled/);
  for (const wrong of [
    { workspace: 'other' },
    { native: '90003' },
    { account: 'personal' },
    { platform: 'instagram-standalone' },
    { format: 'story' },
    { connection: 'ig' },
  ]) {
    enable({ ...pin, ...wrong });
    await assert.rejects(api.createPost(org, draft()), /disabled/);
  }
  enable(pin, pin);
  await assert.rejects(api.createPost(org, draft()), /disabled/);
  assert.equal(await db.post.count(), 0);
});

test('both API paths reject changed settings and unsupported drafts before transforms', async () => {
  enable(pin, ig);
  for (const controller of [web, api]) {
    for (const mutate of [
      (b) => (b.type = 'schedule'),
      (b) => (b.type = 'now'),
      (b) => (b.shortLink = true),
      (b) => b.posts.push(b.posts[0]),
      (b, p) => (p.group = 'legacy'),
      (b, p) => (p.automationId = 'auto'),
      (b, p) => (p.value[0].id = 'legacy'),
      (b, p) => (p.value[0].image[0].thumbnail = 'https://example.invalid/cover.jpg'),
      (b, p) => p.value.push(p.value[0]),
      (b, p) => p.value[0].image.push(file),
      (b, p) => (p.settings.made_with_ai = 'false'),
      (b, p) => (p.settings.direct_upload = 'v2'),
      (b, p) => (p.settings.is_trial_reel = true),
      (b, p) => (p.settings.direct_upload = null),
      (b, p) => (p.settings.__type = 'instagram'),
      (b, p) => (p.settings.post_type = 'story'),
    ]) {
      const b = draft();
      mutate(b, b.posts[0]);
      await assert.rejects(controller.createPost(org, b), /Direct upload held/);
    }
  }
  assert.equal(await db.post.count(), 0);
});

test('web and public API create separate new drafts, without starting workflows', async () => {
  enable(pin, ig, { ...ig, format: 'story' });
  assert.deepEqual(await web.directFormats(org, 'fb'), ['reel']);
  assert.deepEqual(await web.directFormats(org, 'ig'), ['reel', 'story']);
  for (const controller of [web, api]) {
    for (const connection of ['fb', 'ig']) {
      const b = draft(connection);
      if (connection === 'ig') b.posts[0].settings.post_type = 'story';
      const [{ postId }] = await controller.createPost(org, b);
      const row = await get(postId);
      assert.match(postId, /^mdv_1_/);
      assert.equal(row.group, postId);
      assert.equal(row.state, 'DRAFT');
      assert.equal(row.integrationId, connection);
      assert.equal(JSON.parse(row.settings).direct_upload, 'v1');
      assert.equal(row.releaseId, null);
      assert.equal(row.publishDate.toISOString(), '2030-12-22T12:30:00.000Z');
    }
  }
});

test('edits cannot downgrade or retarget a direct draft', async () => {
  enable(pin);
  const [{ postId }] = await api.createPost(org, draft());
  const before = await get(postId);
  const b = draft();
  delete b.posts[0].settings.direct_upload;
  b.posts[0].value[0].id = postId;
  await assert.rejects(web.createPost(org, b), /enrolled/);
  await assert.rejects(service.updatePostSettings(org.id, postId, {}, 'API'), /enrolled/);
  await assert.rejects(service.changeDate(org.id, postId, b.date), /enrolled/);
  if (api.updatePostDate) {
    await assert.rejects(api.updatePostDate(org, postId, { date: '2031-01-01T00:00:00Z' }), /enrolled/);
  }
  await assert.rejects(api.changePostStatus(org, postId, { status: 'schedule' }), /approval/);
  assert.deepEqual(await get(postId), before);
});

test('disabled, missing, edited and unqualified jobs hold before any hosted call', async () => {
  enable(pin);
  const [{ postId }] = await api.createPost(org, draft());
  const row = await edit(postId, { state: 'QUEUE' });
  const ref = await activity.getPost(org.id, postId);
  const list = await activity.getPostsList(org.id, postId);
  assert.deepEqual([ref], list);
  assert.doesNotMatch(JSON.stringify(list), /token|PRIVATE|localhost|uploads|caption|media|http/);
  for (const settings of [null, '{}', '{', row.settings.replace('v1', 'v2'), row.settings]) {
    await edit(postId, { settings });
    await assert.rejects(activity.postSocialPending(ref.integration, list), /Direct upload held/);
  }
  enable();
  await assert.rejects(activity.postSocialPending(ref.integration, list), /disabled/);
  await assert.rejects(activity.postSocial(ref.integration, list), /invalid workflow/);
  await assert.rejects(activity.finalizePost(ref.integration, {}), /held/);
  assert.equal((await get(postId)).releaseId, null);
});

test('legacy draft and pending activities retain the stock paths with an allowlist', async () => {
  enable(pin, ig);
  const b = draft();
  delete b.posts[0].settings.direct_upload;
  const [{ postId }] = await api.createPost(org, b);
  const row = await get(postId);
  assert.doesNotMatch(postId, /^mdv_/);
  assert.equal(row.state, 'DRAFT');
  const worker = new PostActivity(
    service,
    null,
    {
      getSocialIntegration: () => ({ checkPostStatus: (token, state) => state }),
    },
    { decryptTokens: async (channel) => channel }
  );
  const legacy = { providerIdentifier: 'facebook' };
  assert.deepEqual(await worker.checkPostStatus(legacy, { old: true }), { old: true });
  worker.postSocialBody = async () => 'legacy';
  assert.equal(await worker.postSocialPending(legacy, [row]), 'legacy');
  assert.deepEqual(await get(postId), row);
});

test('scheduling requires an independent matching decision; a good grant still needs a qualified provider', async () => {
  const { id, row, grant, path, save } = await approved();
  const schedule = () => api.changePostStatus(org, id, { status: 'schedule' });
  assert.equal((await direct.verify(org.id, id)).revision, sha(fs.readFileSync(path)));
  await assert.rejects(schedule(), /provider not qualified/);
  for (const change of [
    { approved: false },
    { approvedBy: 'Creator' },
    { platform: 'instagram' },
    { native: '90002' },
    { connection: 'ig' },
    { account: 'personal' },
    { brand: 'other' },
    { draft: 'other' },
    { workspace: 'other' },
    { media: 'other' },
    { format: 'story' },
    { original: '' },
    { subtitles: 'invalid' },
    { copy: sha('changed') },
    { credit: 'wrong' },
    { settings: { ...grant.settings, made_with_ai: false } },
    { visibility: 'private' },
    { approvedAt: grant.publishAt + 1 },
    { rightsUntil: grant.windowEnd - 1 },
    { windowEnd: Date.now() - 1 },
    { publishAt: grant.publishAt + 1 },
    { transport: 'hosted' },
  ]) {
    save(change);
    await assert.rejects(schedule(), /approval|approved time/);
  }
  fs.unlinkSync(path);
  await assert.rejects(schedule(), /approval/);
  assert.deepEqual(await get(id), row);
});

test('a queued job cannot outlive its grant, change cut, switch channel or survive cancellation', async () => {
  const { id, row, grant, path, save } = await approved();
  const { revision } = await direct.verify(org.id, id);
  const settings = JSON.stringify({ ...grant.settings, direct_revision: revision });
  await edit(id, { state: 'QUEUE', settings });
  const list = await activity.getPostsList(org.id, id);
  const channel = list[0].integration;
  const dispatch = () => activity.postSocialPending(channel, list);
  await assert.rejects(dispatch(), /time window/);
  const clock = Date.now;
  try {
    Date.now = () => grant.publishAt;
    assert.equal((await direct.verify(org.id, id, channel)).revision, revision);
    await assert.rejects(dispatch(), /missing or changed delivery ownership/);
    for (const key of ['asset', 'original', 'subtitles', 'rights', 'review', 'decision']) {
      save({ [key]: sha('different') });
      await assert.rejects(dispatch(), /changed after scheduling/);
    }
    save();
    await edit(id, { content: 'Changed caption' });
    await assert.rejects(dispatch(), /approval/);
    await edit(id, { content: row.content, integrationId: 'ig' });
    await assert.rejects(dispatch(), /inactive/);
    await edit(id, { integrationId: 'fb' });
    Date.now = () => grant.windowEnd;
    await assert.rejects(dispatch(), /time window/);
    Date.now = () => grant.publishAt;
    fs.unlinkSync(path);
    await assert.rejects(dispatch(), /approval/);
    save();
    await api.changePostStatus(org, id, { status: 'draft' });
    await assert.rejects(dispatch(), /inactive/);
    await assert.rejects(direct.verify(org.id, id), /unsupported provider settings/);
    assert.equal((await get(id)).releaseId, null);
  } finally {
    Date.now = clock;
  }
});

test('only explicit Reel decisions can remain active until publication or cancellation', async () => {
  const { grant, path, target, stored, save } = await approved();
  const clock = Date.now;
  const read = () => withSnapshot(target,
    { phase: 'dispatch', revision: sha(fs.readFileSync(path)) }, stored, file.path, async () => true);
  try {
    const later = grant.windowEnd + 86400000;
    Date.now = () => later;
    save({ windowEnd: null, rightsUntil: null });
    await assert.rejects(read(), /approval/);
    save({ untilCancelled: true });
    await assert.rejects(read(), /approval/);
    save({ untilCancelled: true, windowEnd: null });
    await assert.rejects(read(), /time window/);
    save({ untilCancelled: true, windowEnd: null, rightsUntil: null });
    assert.equal(await read(), true);
    Date.now = () => grant.publishAt - 1;
    await assert.rejects(read(), /time window/);
    Date.now = () => later;
    fs.unlinkSync(path);
    await assert.rejects(withSnapshot(target, { phase: 'schedule' }, stored, file.path, async () => true), /approval/);
  } finally {
    Date.now = clock;
  }
});

test('verified snapshot supports local URL variants and exact offset reads without URL fetching', async () => {
  const { target, stored } = await approved();
  for (const url of [
    file.path,
    `/uploads/${storageKey}`,
    `uploads/${storageKey}`,
    `https://dashboard.example.invalid/uploads/${storageKey}`,
  ]) {
    await withSnapshot(target, { phase: 'schedule' }, stored, url, async ({ read }) => {
      for (const offset of [0, 73123, bytes.length - 1]) {
        const chunks = [];
        for await (const chunk of read(offset)) {
          assert.ok(chunk.length <= 256 * 1024);
          chunks.push(chunk);
        }
        assert.deepEqual(Buffer.concat(chunks), bytes.subarray(offset));
      }
      for (const invalid of [-1, 1.5, bytes.length])
        await assert.rejects(read(invalid).next(), /invalid range/);
    });
  }
});

test('withdrawal or replacement between reads stops before the next chunk', async () => {
  for (const action of ['revoke', 'replace']) {
    const { target, stored, path, video } = await approved();
    await withSnapshot(target, { phase: 'schedule' }, stored, file.path, async ({ read }) => {
      const stream = read();
      const first = await stream.next();
      assert.ok(first.value.length < bytes.length);
      assert.deepEqual(first.value, bytes.subarray(0, first.value.length));
      if (action === 'revoke') fs.unlinkSync(path);
      else replace(video, bytes);
      await assert.rejects(stream.next(), /withdrawn|changed/);
    });
  }
});

test('wrong workspace, unsafe storage, symlinks, writes and replacement fail before streaming', async () => {
  const { target, stored, video, folder, save } = await approved();
  const reject = (row = stored, url = file.path) =>
    assert.rejects(
      withSnapshot(target, { phase: 'schedule' }, row, url, () => assert.fail('must not open')),
      /held/
    );
  for (const change of [
    { organizationId: 'other' },
    { id: 'other' },
    { status: 'processing' },
    { fileSize: 1 },
    { name: 'different.mp4' },
    { path: 'https://example.invalid/uploads/' + storageKey },
    { deletedAt: new Date() },
  ]) {
    await reject({ ...stored, ...change });
  }
  for (const url of [
    file.path + '?copy',
    file.path.replace('/uploads/', '/uploads/../uploads/'),
    file.path.replace('localhost', 'remote.example.invalid'),
    file.path.replace('/uploads/', '/uploads/%2e%2e/'),
  ]) {
    await reject(stored, url);
  }
  save({ storageKey: '../' + storageKey });
  await reject();
  save();
  fs.chmodSync(video, 0o600);
  await reject();
  replace(video, Buffer.alloc(bytes.length));
  await reject();
  const modified = Buffer.from(bytes);
  modified[modified.length - 1] ^= 1;
  replace(video, modified);
  await reject();
  fs.unlinkSync(video);
  await reject();
  fs.symlinkSync('/fixture/synthetic.mp4', video);
  await reject();
  replace(video, bytes);
  fs.linkSync(video, folder + '/alias');
  await reject();
  fs.unlinkSync(folder + '/alias');
  await withSnapshot(target, { phase: 'schedule' }, stored, file.path, async ({ read }) => {
    replace(video, modified);
    await assert.rejects(read().next(), /changed/);
  });
  replace(video, bytes);
  fs.renameSync(folder, folder + '-moved');
  fs.symlinkSync(folder + '-moved', folder);
  await reject();
});

test('Meta providers do not silently substitute an unsupported grant or refresh', async () => {
  const guard = new DirectAccess(null, manager, null);
  for (const dest of [pin, ig]) {
    const provider = manager.getSocialIntegration(dest.platform);
    assert.equal((await provider.refreshToken('synthetic')).accessToken, '');
    assert.equal(provider.directAccess.renewal, 'reconnect');
    await assert.rejects(guard.verify(dest), /encrypted connection unavailable/);
  }
});

test('encrypted connection recovery, narrow renewal, reconnect and redaction', async () => {
  const { randomBytes } = require('node:crypto');
  const secret = randomBytes(24).toString('hex');
  const key = randomBytes(32).toString('base64');
  const logs = [];
  const originals = { log: console.log, warn: console.warn, error: console.error };
  for (const method of Object.keys(originals))
    console[method] = (...data) => logs.push(JSON.stringify(data));
  const scopes = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
  const update = (data) => db.integration.update({ where: { id: 'fb' }, data });
  const start = await channels.getIntegrationById(org.id, 'fb');
  try {
    process.env.ENCRYPTION_PROVIDER = 'local';
    process.env.ENCRYPTION_KEY = key;
    const crypto = new EncryptionService();
    await crypto.onModuleInit();
    const credentials = await crypto.encryptFields({ token: secret, refreshToken: secret + '-renew' }, [
      'token',
      'refreshToken',
    ]);
    assert.ok(crypto.isEncrypted(credentials.token));
    const future = () => Date.now() + 600000;
    const reset = () =>
      update({
        ...credentials,
        tokenExpiration: new Date(future()),
        scopes: JSON.stringify(scopes),
        disabled: false,
        internalId: pin.native,
        refreshNeeded: false,
      });
    await reset();
    const proof = () => ({
      active: true,
      expiresAt: future(),
      consentUntil: future(),
      native: pin.native,
      account: 'page',
      canCreate: true,
      scopes,
    });
    let observed = proof();
    let inspected = 0,
      renewals = 0;
    const provider = {
      directAccess: {
        renewal: 'reconnect',
        async inspect(token) {
          inspected++;
          if (!token.startsWith(secret)) throw new Error('test grant changed');
          return observed;
        },
      },
      async refreshToken() {
        renewals++;
        return {
          id: pin.native,
          accessToken: secret + '-new',
          refreshToken: secret + '-renew',
          expiresIn: 600,
        };
      },
    };
    const providers = { getSocialIntegration: () => provider };
    const refresh = new RefreshIntegrationService(providers, {
      async createOrUpdateIntegration(...args) {
        await update({ token: await crypto.encrypt(args[8]), tokenExpiration: new Date(future()) });
      },
    });
    const recover = () =>
      new DirectAccess(
        new IntegrationRepository(...Array(6).fill({ model: db }), new EncryptionService()),
        providers,
        refresh
      );
    const guard = recover();
    assert.equal(await guard.verify(pin), undefined);
    assert.equal(await recover().verify(pin), undefined);
    assert.equal(inspected, 2);
    process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
    await assert.rejects(recover().verify(pin), /encrypted connection unavailable/);
    process.env.ENCRYPTION_KEY = key;
    for (const invalid of [
      { scopes: '[]' },
      { scopes: null },
      { token: 'unencrypted' },
      { disabled: true },
      { refreshNeeded: true },
      { internalId: '90003' },
    ]) {
      await update(invalid);
      await assert.rejects(guard.verify(pin), /reconnect|identity changed/);
      await reset();
    }
    for (const fail of [
      { active: false },
      { expiresAt: Date.now() - 1 },
      { consentUntil: 0 },
      { account: 'personal' },
      { native: '90004' },
      { canCreate: false },
      { scopes: scopes.slice(1) },
    ]) {
      observed = { ...proof(), ...fail };
      await assert.rejects(guard.verify(pin), /reconnect|permissions changed/);
    }
    observed = proof();
    await update({ tokenExpiration: new Date(1) });
    await assert.rejects(guard.verify(pin), /reconnect/);
    assert.equal(renewals, 0);
    provider.directAccess.renewal = 'postiz';
    await guard.verify(pin);
    assert.equal(renewals, 1);
    await recover().verify(pin);
    assert.equal(renewals, 1);
    const { id } = await approved();
    const gated = new DirectDelivery(new DirectRepository(db), guard, claims);
    const revision = await gated.verify(org.id, id);
    const workflow = await gated.reference(org.id, id);
    provider.directAccess.inspect = async () => {
      throw new Error(`Authorization: ${secret}`);
    };
    await assert.rejects(gated.verify(org.id, id), (error) => {
      logs.push(JSON.stringify(error), error.message);
      return error.message.includes('could not verify');
    });
    const output = JSON.stringify([workflow, revision, logs]);
    assert.ok(!output.includes(secret) && !output.includes(key) && !output.includes(credentials.token));
  } finally {
    Object.assign(console, originals);
    delete process.env.ENCRYPTION_PROVIDER;
    delete process.env.ENCRYPTION_KEY;
    await update({
      token: start.token,
      refreshToken: start.refreshToken,
      tokenExpiration: start.tokenExpiration,
      internalId: start.internalId,
      scopes: start.scopes,
      disabled: start.disabled,
      refreshNeeded: start.refreshNeeded,
    });
  }
});

test('incomplete history holds; a hosted or uncertain booking prevents a replacement', async () => {
  const row = syntheticBooking;
  const history = [{ ...row, uncertain: true }];
  await assert.rejects(claims.claim(row), /reconcile/);
  await assert.rejects(claims.enroll(row, ['recovery', 'unmapped'], history), /unreconciled/);
  await claims.enroll(row, ['recovery'], history);
  await assert.rejects(claims.enroll(row, [], []), /enrollment failed/);
  const result = await claims.claim({
    ...row,
    draft: 'replacement',
    transport: 'direct',
    revision: sha('edit'),
  });
  assert.deepEqual(result, { created: false, owner: 'recovery', phase: 'uncertain' });
  await assert.rejects(claims.owner({ ...row, revision: sha('changed') }), /ownership/);
  assert.equal((await claims.owner(row)).phase, 'uncertain');
});

test('one owner survives racing transports, alternate edits, duplicate draft ids and fresh clients', async () => {
  const row = {
    ...syntheticBooking,
    original: sha('other work'),
    asset: sha('other asset'),
    draft: 'race-1',
  };
  const other = new DirectClaims();
  try {
    const jobs = Array.from({ length: 8 }, (_, i) => ({
      ...row,
      draft: `race-${i}`,
      transport: i % 2 ? 'direct' : 'hosted',
      revision: sha('revision' + i),
      connection: `channel-${i}`,
      asset: sha('version' + i),
    }));
    const outcomes = await Promise.all(jobs.map((job, i) => (i % 2 ? other : claims).claim(job)));
    assert.equal(outcomes.filter((x) => x.created).length, 1);
    assert.equal(new Set(outcomes.map((x) => x.owner)).size, 1);
    const winner = jobs.find((job) => job.draft === outcomes[0].owner);
    assert.equal((await claims.claim(winner)).created, false);
    assert.equal(
      (await other.claim({ ...winner, original: sha('new'), asset: sha('new-cut') })).created,
      false
    );
    await assert.rejects(
      other.claim({ ...winner, draft: 'changed-original', original: sha('new') }),
      /reconcile/
    );
    assert.equal(
      (await claims.claim({ ...winner, draft: 'separate-story', format: 'story' })).created,
      true
    );
    assert.equal((await other.owner(winner)).phase, 'reserved');
  } finally {
    await other.onModuleDestroy();
  }
});

test('the API gates both transports and the worker checks the exact reserved revision', async () => {
  const first = await approved();
  const second = await approved();
  const legacy = await db.post.findFirst({
    where: { integrationId: 'fb', NOT: { id: { startsWith: 'mdv_' } } },
  });
  assert.ok(legacy);
  await claims.enroll(
    pin,
    [legacy.id],
    [
      {
        ...syntheticBooking,
        native: pin.native,
        connection: pin.connection,
        draft: legacy.id,
        uncertain: false,
      },
    ]
  );
  const schedule = (id) => api.changePostStatus(org, id, { status: 'schedule' });
  await assert.rejects(schedule(first.id), /provider not qualified/);
  const booking = await direct.verify(org.id, first.id);
  assert.equal((await claims.claim(booking)).created, true);
  assert.equal((await claims.owner(booking)).phase, 'reserved');
  assert.equal((await claims.claim(await direct.verify(org.id, second.id))).created, false);
  assert.equal((await claims.claim(booking)).created, false);
  const hosted = draft();
  delete hosted.posts[0].settings.direct_upload;
  await assert.rejects(api.createPost(org, hosted), /hosted booking/);
  hosted.posts[0].value[0].id = legacy.id;
  assert.equal(await direct.validate(org.id, hosted), false);
  hosted.posts[0].value[0].image[0].id = 'different-video';
  await assert.rejects(api.createPost(org, hosted), /hosted placement changed/);
  assert.deepEqual(await get(legacy.id), legacy);
  const clock = Date.now;
  try {
    await edit(first.id, {
      state: 'QUEUE',
      settings: JSON.stringify({ ...first.grant.settings, direct_revision: booking.revision }),
    });
    Date.now = () => first.grant.publishAt;
    const list = await activity.getPostsList(org.id, first.id);
    await assert.rejects(
      activity.postSocialPending(list[0].integration, list),
      /provider not qualified/
    );
    first.save({ original: sha('another original') });
    await assert.rejects(
      activity.postSocialPending(list[0].integration, list),
      /changed after scheduling/
    );
  } finally {
    Date.now = clock;
  }
});

test('a reviewed hosted rollout keeps its activation and single companion while direct claims are enabled', async () => {
  const connection = 'legacy-page';
  const account = { ...pin, connection, native: '90018' };
  await db.integration.create({
    data: {
      id: connection,
      internalId: account.native,
      name: 'Legacy',
      type: 'social',
      providerIdentifier: 'facebook',
      organizationId: org.id,
      token: 'SYNTHETIC_PRIVATE',
    },
  });
  const body = draft(connection);
  delete body.posts[0].settings.direct_upload;
  const [{ postId: id }] = await api.createPost(org, body);
  const before = await get(id);
  const hostedBytes = Buffer.concat([bytes, Buffer.from('0000000c66726565686f7374', 'hex')]);
  const parent = {
    ...syntheticBooking,
    native: account.native,
    connection,
    draft: id,
    original: sha('legacy example'),
    asset: sha(hostedBytes),
    revision: sha('separate legacy approvals'),
  };
  await claims.enroll(account, [id], [{ ...parent, uncertain: false }]);
  const origin = 'https://relay.example.invalid';
  const stamp = before.publishDate.getTime();
  const name = `${Math.floor(stamp / 1000) + 3600}-${'a'.repeat(32)}.mp4`;
  const media = { id: 'a'.repeat(32), path: `${origin}/v/${name}` };
  const attach = (m) => service.updatePostAttachments(org.id, id, [m], 'API');
  const rules = {
    origin,
    slots: [{ draft: id, revision: parent.revision, at: stamp, story: true }],
  };
  const clock = Date.now;
  const relay = fs.mkdtempSync('/tmp/relay-');
  const story = () => ({
    type: 'now',
    date: new Date(Date.now()).toISOString(),
    shortLink: false,
    tags: [],
    posts: [
      {
        integration: { id: connection },
        settings: { __type: 'facebook', post_type: 'story', made_with_ai: true },
        value: [{ content: '', image: [{ ...media, id: 'b'.repeat(32) }] }],
      },
    ],
  });
  try {
    Date.now = () => stamp - 3600000;
    await assert.rejects(attach(media));
    process.env.POSTIZ_DIRECT_HOSTED = JSON.stringify(rules);
    process.env.POSTIZ_DIRECT_HOSTED_ROOT = relay;
    replace(`${relay}/${name}`, Buffer.from('wrong'));
    await assert.rejects(attach(media));
    replace(`${relay}/${name}`, hostedBytes);
    await assert.rejects(attach({ ...media, path: media.path.replace('relay.', 'other.') }));
    await attach(media);
    const updated = await get(id);
    assert.deepEqual(JSON.parse(updated.image), [media]);
    assert.equal(updated.state, 'DRAFT');
    assert.equal(updated.publishDate.getTime(), stamp);
    assert.equal(updated.group, before.group);
    await assert.rejects(api.createPost(org, story()));
    Date.now = () => stamp + 63000;
    await assert.rejects(api.createPost(org, story()));
    await edit(id, {
      state: 'PUBLISHED',
      releaseId: '34000',
      publishedAt: new Date(stamp + 12000),
      releaseURL: 'https://www.facebook.com/reel/34000',
    });
    for (const mutate of [
      (b) => (b.posts[0].settings.made_with_ai = false),
      (b) => (b.posts[0].value[0].content = 'changed'),
      (b) => (b.posts[0].settings.post_type = 'post'),
      (b) => (b.posts[0].value[0].image[0].path = file.path),
      (b) => b.posts[0].value[0].image.push(file),
      (b) => (b.type = 'schedule'),
    ]) {
      const b = story();
      mutate(b);
      await assert.rejects(api.createPost(org, b));
    }
    process.env.POSTIZ_DIRECT_HOSTED = JSON.stringify({
      origin,
      slots: [{ ...rules.slots[0], story: false }],
    });
    await assert.rejects(api.createPost(org, story()));
    process.env.POSTIZ_DIRECT_HOSTED = JSON.stringify(rules);
    Date.now = () => stamp + 900000;
    await assert.rejects(api.createPost(org, story()));
    Date.now = () => stamp + 63000;
    const results = await Promise.allSettled([
      api.createPost(org, story()),
      api.createPost(org, story()),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    assert.equal(ok.length, 1);
    const saved = await get(ok[0].value[0].postId);
    assert.equal(saved.state, 'QUEUE');
    assert.equal(JSON.parse(saved.settings).post_type, 'story');
    assert.deepEqual(JSON.parse(saved.image), story().posts[0].value[0].image);
    const booking = await claims.claim({ ...parent, format: 'story', draft: 'other-story' });
    assert.deepEqual(booking, { created: false, owner: saved.id, phase: 'reserved' });
    await assert.rejects(api.createPost(org, story()));
    assert.equal(await db.post.count({ where: { integrationId: connection } }), 2);
  } finally {
    Date.now = clock;
    delete process.env.POSTIZ_DIRECT_HOSTED;
    delete process.env.POSTIZ_DIRECT_HOSTED_ROOT;
  }
});

async function attempt(name) {
  const booking = {
    ...syntheticBooking,
    transport: 'direct',
    draft: 'job-' + name,
    asset: sha('asset-' + name),
    revision: sha('revision-' + name),
    original: sha('original-' + name),
    native: '99990',
  };
  assert.equal((await claims.claim(booking)).created, true);
  const limits = {
    from: Date.now() - 1000,
    until: Date.now() + 600000,
    bytes: bytes.length,
    disclosure: true,
  };
  const calls = { start: 0, transfers: [], finish: 0, reads: 0 };
  const session = '40001';
  const release = String(50000 + name.charCodeAt(0));
  const proof = {
    session,
    release,
    native: booking.native,
    format: booking.format,
    public: true,
    publishedAt: new Date(),
    disclosure: true,
    permalink: `https://example.invalid/reel/${release}`,
  };
  const provider = {
    authorize: async () => {},
    start: async () => {
      calls.start++;
      return { id: session, versioned: true };
    },
    transfer: async (_, offset) => {
      calls.transfers.push(offset);
    },
    status: async () => ({ status: 'ready', session }),
    publish: async () => {
      calls.finish++;
      return release;
    },
    readback: async () => {
      calls.reads++;
      return proof;
    },
    validPermalink: (p) => p.permalink === `https://example.invalid/reel/${p.release}`,
  };
  const step = (readOnly = false) => new DirectAttempt(claims).step(booking, limits, provider, readOnly);
  return { booking, limits, calls, provider, step, proof, session };
}

test('before first heartbeat, duplicate activities cannot create another upload session', async () => {
  await claims.enroll({ platform: 'facebook', native: '99990' }, [], []);
  const { booking, calls, provider, step } = await attempt('a-start');
  provider.start = async () => {
    calls.start++;
    throw new Error('lost start response');
  };
  await Promise.allSettled([step(), step(), step()]);
  assert.equal((await step()).phase, 'starting');
  assert.equal((await step(true)).phase, 'starting');
  assert.equal(calls.start, 1);
  assert.equal((await claims.history(booking)).length, 1);
  await assert.rejects(
    claims.advance(await claims.owner(booking), 'reserved'),
    /invalid delivery transition/
  );
});

test('lost transfer response reconciles without sending the full file again', async () => {
  const { calls, provider, step } = await attempt('b-complete');
  await step();
  provider.transfer = async (_, offset) => {
    calls.transfers.push(offset);
    throw new Error('closed');
  };
  await assert.rejects(step(), /interrupted/);
  assert.equal((await step()).phase, 'ready');
  assert.deepEqual(calls.transfers, [0]);
});

test('only an advanced provider offset can resume after the first transfer deadline', async () => {
  const { calls, provider, step, session } = await attempt('c-partial');
  await step();
  const send = provider.transfer;
  provider.transfer = async (...args) => {
    await send(...args);
    throw new Error('closed');
  };
  await assert.rejects(step(), /interrupted/);
  provider.transfer = send;
  provider.status = async () => ({ status: 'missing', session, offset: 73123 });
  assert.equal((await step()).phase, 'transferring');
  const clock = Date.now;
  try {
    Date.now = () => clock() + 121000;
    const valid = provider.status;
    for (const offset of [0, -1, undefined, bytes.length, 22.3, '1']) {
      provider.status = async () => ({ status: 'missing', session, offset });
      assert.equal((await step()).phase, 'transferring');
    }
    provider.status = valid;
    assert.equal((await step(true)).phase, 'transferring');
    await Promise.allSettled([step(), step()]);
    assert.deepEqual(calls.transfers, [0, 73123]);
  } finally {
    Date.now = clock;
  }
});

test('lost publication response, overdue recovery and a failed receipt commit never repeat publication', async () => {
  const { booking, calls, provider, step, limits, proof } = await attempt('d-publish');
  for (const phase of ['started', 'processing', 'ready']) assert.equal((await step()).phase, phase);
  provider.publish = async () => {
    calls.finish++;
    throw new Error('simulated private error');
  };
  await assert.rejects(step(), /interrupted/);
  const read = provider.readback;
  for (const bad of [
    null,
    { ...proof, public: false },
    { ...proof, native: '99999' },
    { ...proof, disclosure: false },
    { ...proof, format: 'feed' },
    { ...proof, session: '90000' },
    { ...proof, permalink: '' },
  ]) {
    provider.readback = async () => bad;
    assert.equal((await step(true)).phase, 'publishing');
  }
  provider.readback = read;
  const failedStore = Object.create(claims);
  failedStore.advance = async () => {
    throw new Error('receipt commit interrupted');
  };
  await assert.rejects(new DirectAttempt(failedStore).step(booking, limits, provider));
  const clock = Date.now;
  try {
    Date.now = () => limits.until + 5000;
    const fresh = new DirectClaims();
    try {
      const result = await new DirectAttempt(fresh).step(booking, limits, provider, true);
      assert.equal(result.phase, 'confirmed');
      assert.equal(result.release, proof.release);
      assert.equal(result.publishedAt.getTime(), proof.publishedAt.getTime());
      assert.equal((await step()).phase, 'confirmed');
    } finally {
      await fresh.onModuleDestroy();
    }
  } finally {
    Date.now = clock;
  }
  assert.equal(calls.finish, 1);
  assert.equal(calls.start, 1);
  assert.deepEqual(
    (await claims.history(booking)).map((x) => x.phase),
    ['starting', 'started', 'transferring', 'processing', 'ready', 'publishing', 'confirmed']
  );
});

test('revocation after intent or a missed window cannot be retried as a fresh write', async () => {
  const { calls, provider, step, limits } = await attempt('e-revoked');
  limits.until = Date.now() - 1;
  await assert.rejects(step(), /interrupted/);
  limits.until = Date.now() + 60000;
  let checks = 0;
  provider.authorize = async () => {
    if (++checks > 1) throw new Error('revoked');
  };
  await assert.rejects(step(), /interrupted/);
  assert.equal((await step()).phase, 'starting');
  assert.equal(calls.start, 0);
});

test('only a matching negative Page receipt stops further checks without a retry', async () => {
  const { provider, calls, step, session, booking } = await attempt('x-rejected');
  for (let i = 0; i < 4; i++) await step();
  const rejected = { failed: true, session, native: booking.native, format: 'reel' };
  for (const wrong of [{ native: '11111' }, { session: '99999' }, { format: 'story' }]) {
    provider.readback = async () => ({ ...rejected, ...wrong });
    assert.equal((await step(true)).phase, 'confirming');
  }
  provider.readback = async () => rejected;
  assert.equal((await step(true)).phase, 'held');
  provider.readback = async () => assert.fail('held result read again');
  assert.equal((await step()).phase, 'held');
  assert.equal(calls.finish, 1);
});

test('reconciliation annotates the same calendar entry and repairs its receipt without publication', async () => {
  const fixture = await approved();
  const { id, grant } = fixture;
  const cut = Buffer.concat([bytes, Buffer.from([0, 0, 0, 8, 102, 114, 101, 101])]);
  Object.assign(grant, { original: sha('calendar work'), asset: sha(cut), bytes: cut.length });
  fixture.save();
  replace(fixture.video, cut);
  const booking = await direct.verify(org.id, id);
  assert.equal((await claims.claim(booking)).created, true);
  await edit(id, {
    state: 'QUEUE',
    settings: JSON.stringify({ ...grant.settings, direct_revision: booking.revision }),
  });
  const repository = new DirectRepository(db);
  const { provider, calls, proof, limits } = await attempt('f-calendar');
  proof.native = booking.native;
  limits.bytes = cut.length;
  const worker = new DirectAttempt(claims, repository);
  const run = (readOnly = false) => worker.calendarStep(booking, limits, provider, readOnly);
  for (let n = 0; n < 3; n++) await run();
  provider.publish = async () => {
    calls.finish++;
    throw new Error('lost commit');
  };
  await assert.rejects(run(), /reconcile/);
  const unknown = await get(id);
  assert.match(unknown.note, /Publication unconfirmed/);
  assert.equal(unknown.releaseId, null);
  await activity.changeState(id, 'ERROR', 'private transport failure', {
    private: 'must never be stored',
  });
  assert.doesNotMatch((await get(id)).error, /private/);
  const original = provider.readback;
  provider.readback = async () => null;
  for (let n = 0; n < 3; n++) {
    const status = await run(true);
    assert.deepEqual(status, { status: 'pending', pendingData: { directDraft: id } });
  }
  const broken = new DirectAttempt(claims, {
    reflect: async () => {
      throw new Error('calendar unavailable');
    },
  });
  provider.readback = original;
  await assert.rejects(broken.calendarStep(booking, limits, provider, true), /calendar unavailable/);
  assert.equal((await get(id)).releaseId, null);
  assert.equal((await run(true)).postId, proof.release);
  const published = await get(id);
  assert.equal(published.state, 'PUBLISHED');
  assert.equal(published.publishedAt.getTime(), proof.publishedAt.getTime());
  assert.equal(published.note, null);
  assert.equal(published.releaseURL, proof.permalink);
  assert.equal((await run()).postId, proof.release);
  await activity.updatePost(id, proof.release, proof.permalink);
  await activity.changeState(id, 'ERROR', 'late workflow error');
  await assert.rejects(activity.updatePost(id, 'unverified', proof.permalink), /matching verified/);
  assert.deepEqual(await get(id), published);
  assert.equal(calls.finish, 1);
  assert.equal(calls.start, 1);
  await assert.rejects(service.updateReleaseId(org.id, id, 'unrelated'), /enrolled/);
  await assert.rejects(api.changePostStatus(org, id, { status: 'schedule' }), /inactive/);
});

test('one original on two providers keeps independent sessions, publications and receipts', async () => {
  const primary = await attempt('g-primary');
  const second = {
    ...primary.booking,
    draft: 'second-platform',
    platform: 'example',
    connection: 'example',
  };
  await claims.enroll(second, [], []);
  assert.equal((await claims.claim(second)).created, true);
  const alternate = {
    ...primary.provider,
    start: async () => ({ id: '88888', versioned: false }),
    status: async (session) => ({ session: session.id, status: 'ready' }),
    readback: async (session) => ({ ...primary.proof, session: session.id }),
  };
  const worker = new DirectAttempt(claims);
  for (const phase of ['started', 'processing', 'ready', 'confirming', 'confirmed']) {
    assert.equal((await primary.step()).phase, phase);
    assert.equal((await worker.step(second, primary.limits, alternate)).phase, phase);
  }
  const a = await claims.owner(primary.booking),
    b = await claims.owner(second);
  assert.equal(a.original, b.original);
  assert.notEqual(a.session, b.session);
  assert.equal(a.release, b.release);
  assert.equal((await primary.step()).phase, 'confirmed');
  assert.equal((await worker.step(second, primary.limits, alternate)).phase, 'confirmed');
  assert.equal(primary.calls.finish, 2);
});

test('transfer pins HTTPS origin, paths, session, size and headers with no redirects', async () => {
  const uri = 'https://rupload.facebook.com/video-upload/v27.0/321';
  const session = uploadSession('facebook', '321', uri);
  for (const bad of [
    uri.replace('https:', 'http:'),
    uri + '?x',
    uri + '#fragment',
    uri + '9',
    uri.replace('v27', 'v25'),
    uri.replace('.com/', '.com.example.invalid/'),
    uri.replace('facebook.com', 'facebook.com@other.invalid'),
    uri.replace('video-upload', 'ig-api-upload'),
    uri.replace('/321', '/../321'),
  ]) {
    assert.throws(() => uploadSession('facebook', '321', bad), /unexpected upload/);
  }
  const calls = [];
  const transport = new MetaTransport(pin, claims, async (url, init) => {
    assert.equal(url, uri);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers.Authorization, 'OAuth synthetic');
    assert.equal(init.headers.file_size, String(bytes.length));
    assert.equal(init.headers.offset, '73123');
    assert.equal(init.headers['Content-Length'], String(bytes.length - 73123));
    const chunks = [];
    for await (const data of init.body) chunks.push(data);
    calls.push(Buffer.concat(chunks));
    return Response.json({ success: true });
  });
  const quota = { used: 1, limit: 30, checkedAt: Date.now() };
  const send = (stream, until = Date.now() + 5000, capacity = quota) =>
    transport.transfer('synthetic', session, bytes.length, 73123, stream, until, capacity);
  async function* data(end) {
    for (let n = 73123; n < end; n += 65536) yield bytes.subarray(n, Math.min(end, n + 65536));
  }
  await send(data(bytes.length));
  assert.deepEqual(calls, [bytes.subarray(73123)]);
  await assert.rejects(send(data(bytes.length - 1)), /incomplete transfer/);
  await assert.rejects(send(data(bytes.length), Date.now() - 1), /window closed/);
  for (const cap of [{ used: 30 }, { used: -1 }, { limit: 0 }, { checkedAt: Date.now() - 61000 }]) {
    await assert.rejects(send(data(bytes.length), Date.now() + 5000, { ...quota, ...cap }), /capacity/);
  }
  assert.equal(calls.length, 1);
  await assert.rejects(
    transport.write('synthetic', 'video_reels', { file_url: uri }, Date.now() + 5000, quota),
    /invalid Graph/
  );
});

test('redirects, malformed replies, overlong responses, timeouts and rate limits hold with one request', async () => {
  const target = { ...pin, native: '99991' };
  await claims.enroll(target, [], []);
  for (const response of [
    () => new Response('', { status: 302, headers: { Location: 'https://example.invalid' } }),
    () => new Response('{'),
    () => Response.json(['invalid']),
    () => Response.json({ message: 'x'.repeat(262145) }),
    () => {
      throw new Error('private response');
    },
    async (_, init) => {
      const timer = setTimeout(() => {}, 500);
      try {
        await require('node:events').once(init.signal, 'abort');
      } finally {
        clearTimeout(timer);
      }
      throw new Error('timeout');
    },
    () => new Response('', { status: 429, headers: { 'Retry-After': '120' } }),
  ]) {
    let count = 0;
    const transport = new MetaTransport(target, claims, (...args) => {
      count++;
      return response(...args);
    });
    await assert.rejects(
      transport.write(
        'synthetic',
        'video_reels',
        { upload_phase: 'start' },
        Date.now() + (response.length ? 300 : 5000),
        { used: 0, limit: 1, checkedAt: Date.now() }
      ),
      (error) =>
        error.message.startsWith('Direct upload held') && !error.message.includes('private response')
    );
    assert.equal(count, 1);
  }
  const other = new DirectClaims();
  try {
    await assert.rejects(other.available(target), /rate limited/);
  } finally {
    await other.onModuleDestroy();
  }
});

test('concurrent transfer slots are shared by native account across connections and by host', async () => {
  const a = { ...pin, native: '99992' },
    b = { ...pin, native: '99993' };
  await claims.enroll(a, [], []);
  await claims.enroll(b, [], []);
  await claims.withSlot(pin, async () => {
    await assert.rejects(
      claims.withSlot({ ...pin, connection: 'alias' }, async () => assert.fail()),
      /slot/
    );
    await claims.withSlot(a, async () => {
      await assert.rejects(
        claims.withSlot(b, async () => assert.fail()),
        /slot/
      );
    });
  });
  assert.equal(await claims.withSlot(b, async () => 42), 42);
});

function harness(provider, proof) {
  const starts = [];
  const temporal = {
    client: {
      getRawClient: () => ({
        workflow: { start: async (name, options) => starts.push({ name, options }) },
      }),
    },
  };
  const scopes = [
    'pages_show_list',
    'pages_read_engagement',
    'pages_manage_posts',
    'instagram_basic',
    'instagram_content_publish',
  ];
  const connection = {
    directConnection: async (workspace, id) => ({
      ...(await channels.getIntegrationById(workspace, id)),
      ...(id === 'ig' ? { token: 'fixture-page___fixture-user' } : {}),
      scopes: JSON.stringify(scopes),
    }),
  };
  provider.directAccess = {
    renewal: 'reconnect',
    inspect: async () => ({
      scopes,
      active: true,
      canCreate: true,
      expiresAt: Date.now() + 600000,
      consentUntil: Date.now() + 600000,
      ...proof,
    }),
  };
  const providers = { getSocialIntegration: () => provider };
  const access = new DirectAccess(connection, providers, null);
  const repo = new DirectRepository(db);
  const delivery = new DirectDelivery(repo, access, claims, new DirectAttempt(claims, repo));
  const posts = new PostsService(
    delivery,
    repository,
    providers,
    channels,
    null,
    null,
    null,
    temporal,
    null,
    null,
    organizations
  );
  return {
    api: new PublicIntegrationsController(channels, posts),
    worker: new PostActivity(posts),
    delivery,
    starts,
  };
}

test('Page receipt waits span more than 90 checks without another mutation', async () => {
  const temporal = load.resolve('@temporalio/workflow');
  const saved = require.cache[temporal];
  const path = './apps/orchestrator/src/workflows/post-workflows/direct.page.reel.v1';
  const postId = 'mdv_1_081d4b2f-e37e-4d57-9987-1a8320810001';
  const input = { postId, organizationId: 'lab', taskQueue: 'facebook' };
  const integration = { organizationId: 'lab', providerIdentifier: 'facebook', directDraft: postId };
  const post = { id: postId, state: 'QUEUE', integration, publishDate: new Date(0) };
  const pendingData = { directDraft: postId };
  const proof = { ...pendingData, confirmation: true };
  const timers = [];
  const calls = { start: 0, finish: 0, read: 0, confirmed: 0, failed: 0, compact: 0 };
  let invalid = false;
  const activities = {
    getPost: async () => post,
    getPostsList: async () => [post],
    postSocialPending: async () => {
      calls.start++;
      return [{ status: 'pending', pendingData }];
    },
    checkPostStatus: async (_, data) => {
      if (!data.confirmation || invalid) return { status: 'ready', pendingData: data };
      calls.read++;
      return calls.read < 102
        ? { status: 'pending', pendingData: proof }
        : { status: 'completed', postId: '82001', releaseURL: 'https://example.invalid/82001' };
    },
    finalizePost: async () => {
      calls.finish++;
      return { status: 'pending', pendingData: proof };
    },
    updatePost: async () => calls.confirmed++,
    changeState: async () => calls.failed++,
  };
  try {
    let run;
    require.cache[temporal] = {
      loaded: true,
      exports: {
        defineSignal: () => 'poke',
        setHandler: () => {},
        proxyActivities: () => activities,
        sleep: async (ms) => timers.push(ms),
        continueAsNew: async (arg) => {
          calls.compact++;
          assert.deepEqual(arg, { ...input, confirmation: true });
          return run(arg);
        },
      },
    };
    run = load(path).directPageReelV1;
    await run(input);
    assert.deepEqual(calls, { start: 1, finish: 1, read: 102, confirmed: 1, failed: 0, compact: 2 });
    assert.deepEqual(timers.slice(0, 6), [30000, 60000, 120000, 240000, 480000, 900000]);
    assert.ok(timers.slice(6).every((t) => t === 900000));
    invalid = true;
    await run({ ...input, confirmation: true });
    assert.equal(calls.finish, 1);
    assert.equal(calls.start, 1);
    assert.equal(calls.failed, 1);
    post.state = 'DRAFT';
    await run(input);
    assert.equal(calls.start, 1);
  } finally {
    if (saved) require.cache[temporal] = saved;
    else delete require.cache[temporal];
    delete require.cache[load.resolve(path)];
  }
});

function pagePost(id, created, changes = {}) {
  return {
    id: `${pin.native}_44201`,
    is_published: true,
    permalink_url: `https://www.facebook.com/reel/${id}/`,
    created_time: new Date(created).toISOString().replace('Z', '+0000'),
    attachments: { data: [{ target: { id } }] },
    ...changes,
  };
}

test('Page Reel from schedule through pending activities, lost finish and verified readback', async () => {
  const f = await approved();
  const cut = Buffer.concat([bytes, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, 1])]);
  const { id, grant } = f;
  Object.assign(grant, {
    original: sha('Page Reel experiment'),
    asset: sha(cut),
    bytes: cut.length,
    publishAt: Math.ceil(grant.publishAt / 1000) * 1000,
  });
  await edit(id, { publishDate: new Date(grant.publishAt) });
  f.save();
  replace(f.video, cut);
  const proof = {
    native: pin.native,
    account: 'page',
    tasks: ['CREATE_CONTENT'],
    login: 'facebook',
    grantType: 'page',
    disclosureSupported: true,
    reelReadbackVerified: true,
    quota: { checkedAt: Date.now(), used: 2, limit: 30 },
  };
  const calls = { start: 0, transfer: 0, finish: 0 };
  let mode = 'feed';
  const link = 'https://www.facebook.com/reel/87001/';
  const wire = async (url, init) => {
    const u = new URL(url);
    const params = init.body;
    if (u.hostname === 'rupload.facebook.com') {
      assert.equal(u.pathname, '/video-upload/v27.0/87001');
      calls.transfer++;
      const uploaded = [];
      for await (const chunk of params) uploaded.push(chunk);
      assert.deepEqual(Buffer.concat(uploaded), cut);
      return Response.json({ success: true });
    }
    assert.equal(u.hostname, 'graph.facebook.com');
    if (init.method === 'POST') {
      assert.equal(u.pathname, '/v27.0/90001/video_reels');
      assert.equal(params.has('file_url'), false);
      if (params.get('upload_phase') === 'start') {
        calls.start++;
        return Response.json({
          video_id: '87001',
          upload_url: 'https://rupload.facebook.com/video-upload/v27.0/87001',
        });
      }
      calls.finish++;
      assert.equal(params.get('video_state'), 'PUBLISHED');
      assert.equal(params.get('description'), f.row.content);
      assert.equal(params.get('is_ai_generated'), 'true');
      throw new Error('accepted, response lost');
    }
    if (u.pathname.endsWith('/video_reels'))
      return Response.json({ data: mode === 'feed' ? [] : [{ id: '87001' }] });
    if (u.pathname.endsWith('/published_posts'))
      return Response.json({ data: [pagePost('87001', grant.publishAt)] });
    assert.equal(u.pathname, '/v27.0/87001');
    return Response.json({
      id: '87001',
      from: { id: mode === 'other' ? '99000' : pin.native },
      permalink_url: '/reel/87001/',
      is_ai_generated: mode !== 'disclosure',
      status: {
        video_status: 'ready',
        uploading_phase: { status: 'complete' },
        processing_phase: { status: 'complete' },
        publishing_phase: calls.finish
          ? {
              status: 'complete',
              publish_status: 'published',
              publish_time: new Date(grant.publishAt).toISOString().replace('Z', '+0000'),
            }
          : { status: 'not_started' },
      },
    });
  };
  const provider = new FacebookProvider();
  const factory = provider.directUpload;
  provider.directUpload = (ctx) => factory(ctx, wire);
  const { api, worker, delivery, starts } = harness(provider, proof);
  const schedule = () => api.changePostStatus(org, id, { status: 'schedule' });
  const clock = Date.now;
  try {
    process.env.POSTIZ_DIRECT_DISPATCH = 'v1';
    for (const change of [
      { tasks: [] },
      { disclosureSupported: false },
      { reelReadbackVerified: false },
      { grantType: 'user' },
      { quota: { used: 30, limit: 30 } },
    ]) {
      const prior = { ...proof };
      Object.assign(proof, change);
      await assert.rejects(schedule(), /held/);
      Object.assign(proof, prior);
    }
    assert.equal(starts.length, 0);
    await schedule();
    assert.equal(starts.length, 1);
    assert.equal(starts[0].name, 'directPageReelV1');
    assert.equal(starts[0].options.workflowId, `post_${id}`);
    assert.doesNotMatch(JSON.stringify(starts), /token|PRIVATE|uploads|caption|Authorization/);
    await assert.rejects(schedule(), /inactive/);
    Date.now = () => grant.publishAt + 1000;
    proof.quota.checkedAt = Date.now();
    const list = await worker.getPostsList(org.id, id);
    const channel = list[0].integration;
    await assert.rejects(delivery.reconcilePageReel(org.id, id), /publication to reconcile/);
    assert.deepEqual(calls, { start: 0, transfer: 0, finish: 0 });
    const [pending] = await worker.postSocialPending(channel, list);
    const data = pending.pendingData;
    assert.deepEqual(data, { directDraft: id });
    const check = () => worker.checkPostStatus(channel, data);
    const finalize = () => worker.finalizePost(channel, data);
    assert.equal((await check()).status, 'ready');
    await finalize();
    assert.equal((await check()).status, 'ready');
    const waiting = await finalize();
    assert.equal(waiting.status, 'pending');
    assert.equal(waiting.pendingData.confirmation, true);
    await assert.rejects(worker.finalizePost(channel, waiting.pendingData), /cannot publish/);
    for (mode of ['feed', 'other', 'disclosure']) {
      assert.equal((await check()).status, 'pending');
      assert.equal((await get(id)).releaseId, null);
    }
    await worker.changeState(id, 'ERROR');
    await assert.rejects(check(), /inactive draft/);
    assert.equal((await delivery.reconcilePageReel(org.id, id)).status, 'pending');
    assert.equal((await get(id)).state, 'ERROR');
    mode = 'verified';
    const result = await delivery.reconcilePageReel(org.id, id);
    assert.deepEqual(result, { status: 'completed', postId: '87001', releaseURL: link });
    await worker.updatePost(id, result.postId, result.releaseURL);
    assert.equal((await get(id)).publishedAt.getTime(), grant.publishAt);
    assert.equal((await get(id)).error, null);
    assert.equal((await get(id)).state, 'PUBLISHED');
    assert.equal(starts.length, 1);
    assert.deepEqual(calls, { start: 1, transfer: 1, finish: 1 });
  } finally {
    Date.now = clock;
    delete process.env.POSTIZ_DIRECT_DISPATCH;
  }
});

test('a fully received Page Reel can finish before processing starts; partial and conflicting uploads cannot', async () => {
  const session = { id: '81518', versioned: true };
  const grant = {
    bytes: bytes.length, durationMs: 4000, settings: { made_with_ai: false },
    disclosureNotRequired: true, windowEnd: Date.now() + 60000,
  };
  const proof = {
    native: pin.native, account: 'page', tasks: ['CREATE_CONTENT'], login: 'facebook',
    grantType: 'page', disclosureSupported: false, reelReadbackVerified: true,
    quota: { checkedAt: Date.now(), used: 2, limit: 30 },
  };
  const status = {
    video_status: 'upload_complete',
    uploading_phase: { status: 'complete', bytes_transferred: grant.bytes },
    processing_phase: { status: 'not_started' },
    publishing_phase: { status: 'not_started' },
  };
  let current = status;
  const ops = new FacebookProvider().directUpload(
    { pin, proof, video: { grant }, claims, token: 'synthetic' },
    async (_, init) => {
      assert.equal(init.method, 'GET');
      return Response.json({ id: session.id, status: current });
    }
  );
  for (const fields of [
    { bytes_transferred: grant.bytes },
    { bytes_transfered: grant.bytes },
    { bytes_transferred: grant.bytes, bytes_transfered: grant.bytes, source_file_size: grant.bytes },
  ]) {
    current = { ...status, uploading_phase: { status: 'complete', ...fields } };
    assert.equal((await ops.status(session)).status, 'ready');
  }
  for (const delta of [
    { uploading_phase: { status: 'complete' } },
    { uploading_phase: { ...status.uploading_phase, bytes_transferred: grant.bytes - 1 } },
    { uploading_phase: { ...status.uploading_phase, source_file_size: grant.bytes + 1 } },
    { uploading_phase: { ...status.uploading_phase, bytes_transfered: grant.bytes - 1 } },
    { processing_phase: { status: 'error' } },
    { publishing_phase: { status: 'completed' } },
    { publishing_phase: { status: 'not_started', publish_status: 'published' } },
    { video_status: 'expired' },
  ]) {
    current = { ...status, ...delta };
    const result = await ops.status(session).catch(() => ({ status: 'held' }));
    assert.notEqual(result.status, 'ready');
  }
});

test('a reviewed exempt Page Reel needs no label field, while its caption and release evidence remain exact', async () => {
  const f = await approved();
  const { id, grant, save, video } = f;
  const cut = Buffer.concat([bytes, Buffer.from([0, 0, 0, 9, 102, 114, 101, 101, 7])]);
  Object.assign(grant, {
    original: sha('illustration'),
    asset: sha(cut),
    bytes: cut.length,
    settings: { ...grant.settings, made_with_ai: false },
    publishAt: Math.ceil(grant.publishAt / 1000) * 1000,
  });
  await edit(id, { settings: JSON.stringify(grant.settings), publishDate: new Date(grant.publishAt) });
  replace(video, cut);
  save();
  const proof = {
    native: pin.native,
    account: 'page',
    tasks: ['CREATE_CONTENT'],
    login: 'facebook',
    grantType: 'page',
    disclosureSupported: false,
    reelReadbackVerified: true,
    quota: { checkedAt: Date.now(), used: 1, limit: 30 },
  };
  const provider = new FacebookProvider();
  const factory = provider.directUpload;
  let finished = 0,
    transferred = 0;
  provider.directUpload = (ctx) =>
    factory(ctx, async (url, init) => {
      const u = new URL(url);
      if (u.hostname === 'rupload.facebook.com') {
        const data = [];
        for await (const chunk of init.body) data.push(chunk);
        assert.deepEqual(Buffer.concat(data), cut);
        transferred++;
        return Response.json({ success: true });
      }
      if (init.method === 'POST') {
        if (init.body.get('upload_phase') === 'start')
          return Response.json({
            video_id: '87555',
            upload_url: 'https://rupload.facebook.com/video-upload/87555',
          });
        assert.equal(init.body.has('is_ai_generated'), false);
        assert.equal(init.body.get('description'), f.row.content);
        finished++;
        return Response.json({ success: true });
      }
      assert.equal(u.searchParams.get('fields').includes('is_ai_generated'), false);
      if (u.pathname.endsWith('/video_reels')) return Response.json({ data: [{ id: '87555' }] });
      if (u.pathname.endsWith('/published_posts')) {
        assert.equal(init.method, 'GET');
        assert.equal(u.pathname, `/v27.0/${pin.native}/published_posts`);
        return Response.json({ data: [pagePost('87555', grant.publishAt + 5000)] });
      }
      return Response.json({
        id: '87555',
        from: { id: pin.native },
        permalink_url: '/reel/87555/',
        status: {
          video_status: finished ? 'ready' : 'upload_complete',
          uploading_phase: { status: 'complete', bytes_transferred: cut.length },
          processing_phase: { status: finished ? 'complete' : 'not_started' },
          publishing_phase: finished
            ? { status: 'completed', publish_status: 'published', publish_time: grant.publishAt / 1000 - 3600 }
            : { status: 'not_started' },
        },
      });
    });
  const { api, worker, starts } = harness(provider, proof);
  const schedule = () => api.changePostStatus(org, id, { status: 'schedule' });
  const clock = Date.now;
  try {
    process.env.POSTIZ_DIRECT_DISPATCH = 'v1';
    await assert.rejects(schedule(), /explicitly establish/);
    save({ disclosureNotRequired: true, untilCancelled: true, windowEnd: null, rightsUntil: null });
    proof.reelReadbackVerified = false;
    await assert.rejects(schedule(), /evidence/);
    proof.reelReadbackVerified = true;
    assert.equal(starts.length, 0);
    await schedule();
    Date.now = () => grant.publishAt + 1000;
    proof.quota.checkedAt = Date.now();
    const list = await worker.getPostsList(org.id, id);
    const channel = list[0].integration;
    const [pending] = await worker.postSocialPending(channel, list);
    assert.equal((await worker.checkPostStatus(channel, pending.pendingData)).status, 'ready');
    await worker.finalizePost(channel, pending.pendingData);
    const { MetaReadLimit } = load(`${lib}/integrations/social/meta.direct.inspect`);
    const inspect = provider.directAccess.inspect;
    let probes = 0;
    provider.directAccess.inspect = async () => {
      probes++;
      throw new MetaReadLimit(180);
    };
    for (let i = 0; i < 3; i++) {
      assert.equal((await worker.checkPostStatus(channel, pending.pendingData)).status, 'pending');
    }
    assert.equal(probes, 1);
    assert.equal(finished, 0);
    assert.equal(transferred, 1);
    provider.directAccess.inspect = inspect;
    Date.now = () => grant.publishAt + 181001;
    proof.quota.checkedAt = Date.now();
    assert.equal((await worker.checkPostStatus(channel, pending.pendingData)).status, 'ready');
    await worker.finalizePost(channel, pending.pendingData);
    assert.equal((await worker.checkPostStatus(channel, pending.pendingData)).postId, '87555');
    assert.equal((await get(id)).publishedAt.getTime(), grant.publishAt + 5000);
    assert.equal(finished, 1);
    assert.equal(transferred, 1);
  } finally {
    await db.$executeRaw`UPDATE postiz_delivery."DeliveryAccount" SET "blockedUntil"=NULL WHERE native='90001'`;
    Date.now = clock;
    delete process.env.POSTIZ_DIRECT_DISPATCH;
  }
});

test('only the exact published Page post can date a Reel, even if the upload timestamp looks valid', async () => {
  const id = '82551';
  const at = Math.floor(Date.now() / 1000) * 1000 - 90000;
  const grant = { bytes: bytes.length, durationMs: 4000, publishAt: at,
    settings: { made_with_ai: false }, disclosureNotRequired: true, windowEnd: at + 60000 };
  const proof = {
    native: pin.native, account: 'page', tasks: ['CREATE_CONTENT'], login: 'facebook',
    grantType: 'page', disclosureSupported: false, reelReadbackVerified: true,
    quota: { checkedAt: Date.now(), used: 1, limit: 30 },
  };
  const exact = pagePost(id, at + 5000);
  let posts = [];
  const ops = new FacebookProvider().directUpload(
    { pin, proof, video: { grant }, claims, token: 'synthetic' },
    async (url, init) => {
      assert.equal(init.method, 'GET');
      const u = new URL(url);
      if (u.pathname.endsWith('/published_posts')) {
        assert.equal(u.pathname, `/v27.0/${pin.native}/published_posts`);
        assert.equal(u.searchParams.get('fields'), 'id,created_time,permalink_url,is_published,attachments{target}');
        return Response.json({ data: posts });
      }
      if (u.pathname.endsWith('/video_reels')) return Response.json({ data: [{ id }] });
      return Response.json({ id, from: { id: pin.native }, permalink_url: `/reel/${id}/`,
        status: { video_status: 'ready', publishing_phase: {
          status: 'completed', publish_status: 'published', publish_time: at / 1000 + 1,
        } } });
    }
  );
  const read = () => ops.readback({ id, versioned: true }, null);
  for (posts of [
    [], [exact, exact], [{ ...exact, is_published: false }],
    [{ ...exact, id: '91111_44201' }], [{ ...exact, created_time: 'invalid' }],
    [{ ...exact, attachments: { data: [{ target: { id: '82552' } }] } }],
    [{ ...exact, attachments: { data: [] } }],
    [{ ...exact, permalink_url: `https://example.invalid/reel/${id}/` }],
    [pagePost(id, at - 1000)], [pagePost(id, at + 60000)],
  ]) assert.equal(await read(), null);
  posts = [pagePost('93000', at + 8000), exact];
  assert.equal((await read()).publishedAt.getTime(), at + 5000);
});

test('Page Stories use fresh footage, separate approval, a verified companion and matching Story IDs', async () => {
  const clip = fs.readFileSync('/fixture/story.mp4');
  assert.notEqual(sha(clip), sha(bytes));
  const page = { ...pin, format: 'story' };
  const reel = await db.post.findFirst({ where: { releaseId: '87001', state: 'PUBLISHED' } });
  assert.ok(reel);
  const companion = { draft: reel.id, release: reel.releaseId, scheduled: reel.publishDate.getTime() };
  const start = companion.scheduled + 60000;
  const f = await approved();
  const { id, grant, save, video } = f;
  const story = { separate: true, unused: true, companion };
  const key = '2030/02/02/' + 'b'.repeat(32) + '.mp4';
  const media = { id: 'story-file', path: 'http://localhost:4200/uploads/' + key };
  await db.media.create({
    data: {
      ...media,
      name: key.split('/').pop(),
      organizationId: org.id,
      type: 'video',
      fileSize: clip.length,
    },
  });
  Object.assign(grant, {
    ...page,
    original: sha('fresh-story'),
    asset: sha(clip),
    bytes: clip.length,
    storageKey: key,
    media: media.id,
    copy: sha(''),
    credit: '',
    publishAt: start,
    windowEnd: start + 60000,
    rightsUntil: start + 300000,
    story,
    settings: { ...grant.settings, post_type: 'story' },
  });
  await edit(id, {
    publishDate: new Date(start),
    content: '',
    image: JSON.stringify([media]),
    settings: JSON.stringify(grant.settings),
  });
  replace(video, clip);
  enable(page);
  const proof = {
    native: pin.native,
    account: 'page',
    tasks: ['CREATE_CONTENT'],
    login: 'facebook',
    grantType: 'page',
    disclosureSupported: true,
    unusedFootage: true,
    quota: { checkedAt: Date.now(), used: 3, limit: 30 },
  };
  const provider = new FacebookProvider();
  const factory = provider.directUpload;
  let mode = 'wrong-id',
    finishes = 0;
  const url = 'https://www.facebook.com/stories/88002';
  provider.directUpload = (ctx) =>
    factory(ctx, async (location, init) => {
      const u = new URL(location);
      if (u.hostname === 'rupload.facebook.com') {
        assert.equal(u.pathname, '/video-upload/88001');
        const sent = [];
        for await (const chunk of init.body) sent.push(chunk);
        assert.deepEqual(Buffer.concat(sent), clip);
        return Response.json({ success: true });
      }
      if (init.method === 'POST') {
        assert.equal(u.pathname, '/v27.0/90001/video_stories');
        if (init.body.get('upload_phase') === 'start')
          return Response.json({
            video_id: '88001',
            upload_url: 'https://rupload.facebook.com/video-upload/88001',
          });
        assert.equal(init.body.has('video_state'), false);
        assert.equal(init.body.has('description'), false);
        assert.equal(init.body.get('is_ai_generated'), 'true');
        finishes++;
        return Response.json({ post_id: '88002', success: true });
      }
      if (u.pathname.endsWith('/stories'))
        return Response.json({
          data: [
            {
              media_id: mode === 'wrong-id' ? '777' : '88001',
              post_id: mode === 'wrong-post' ? '123' : '88002',
              status: 'PUBLISHED',
              url,
            },
          ],
        });
      return Response.json({
        id: '88001',
        from: { id: pin.native },
        is_ai_generated: true,
        status: {
          video_status: 'ready',
          uploading_phase: { status: 'complete' },
          processing_phase: { status: 'complete' },
          publishing_phase: finishes
            ? { status: 'complete', publish_status: 'published', publish_time: start / 1000 }
            : { status: 'not_started' },
        },
      });
    });
  const { api, worker, starts } = harness(provider, proof);
  const schedule = () => api.changePostStatus(org, id, { status: 'schedule' });
  const clock = Date.now;
  try {
    Date.now = () => start - 30000;
    proof.quota.checkedAt = Date.now();
    process.env.POSTIZ_DIRECT_DISPATCH = 'v1';
    for (const invalid of [
      { durationMs: 60001 },
      { story: undefined },
      { story: { ...story, separate: false } },
      { story: { ...story, unused: false } },
      { asset: sha(bytes) },
      { windowEnd: start + 900001, rightsUntil: start + 950000 },
      { story: { ...story, companion: { ...companion, release: '1234' } } },
    ]) {
      save(invalid);
      await assert.rejects(schedule(), /held/);
    }
    save();
    await assert.rejects(claims.checkStory(page, id, sha(bytes)), /previously booked/);
    proof.unusedFootage = false;
    await assert.rejects(schedule(), /footage/);
    proof.unusedFootage = true;
    assert.equal(starts.length, 0);
    await schedule();
    Date.now = () => start + 500;
    const list = await worker.getPostsList(org.id, id);
    const channel = list[0].integration;
    const [pending] = await worker.postSocialPending(channel, list);
    const check = () => worker.checkPostStatus(channel, pending.pendingData);
    for (let n = 0; n < 2; n++) {
      assert.equal((await check()).status, 'ready');
      await worker.finalizePost(channel, pending.pendingData);
    }
    for (mode of ['wrong-id', 'wrong-post']) assert.equal((await check()).status, 'pending');
    mode = 'ok';
    assert.equal((await check()).postId, '88002');
    assert.equal((await get(id)).releaseURL, url);
    assert.equal(finishes, 1);
  } finally {
    Date.now = clock;
    delete process.env.POSTIZ_DIRECT_DISPATCH;
  }
});

function igProof() {
  return {
    native: ig.native,
    account: 'business',
    login: 'business',
    grantType: 'page',
    compatibleGrant: true,
    linkedPage: '77701',
    selectedPage: '77701',
    linkedAccount: ig.native,
    publishingAuthorized: true,
    tasks: ['CREATE_CONTENT'],
    businessManaged: false,
    disclosureSupported: true,
    scopes: ['pages_show_list', 'pages_read_engagement', 'instagram_basic', 'instagram_content_publish'],
    quota: { checkedAt: Date.now(), limit: 50, used: 3 },
  };
}
test('Instagram checks the login product, grant, linked account, roles, current quota and disclosure', () => {
  const { instagramEligibility: check } = load(`${lib}/integrations/social/instagram.direct`);
  const proof = igProof();
  assert.equal(check({ pin: ig, proof }).used, 3);
  for (const invalid of [
    { login: 'standalone' },
    { login: 'facebook' },
    { compatibleGrant: false },
    { grantType: 'system' },
    { linkedPage: 'other' },
    { selectedPage: undefined },
    { linkedAccount: '77702' },
    { account: 'personal' },
    { publishingAuthorized: false },
    { businessManaged: true },
    { businessManaged: undefined },
    { tasks: [] },
    { scopes: proof.scopes.slice(1) },
    { quota: undefined },
    { quota: { ...proof.quota, used: 50 } },
    { quota: { ...proof.quota, checkedAt: Date.now() - 61000 } },
    { disclosureSupported: false },
  ]) {
    assert.throws(() => check({ pin: ig, proof: { ...proof, ...invalid } }), /held/);
  }
  const creator = { ...ig, account: 'creator' };
  assert.ok(check({ pin: creator, proof: { ...proof, account: 'creator', tasks: ['MANAGE'] } }));
  assert.throws(
    () => check({ pin: { ...creator, format: 'story' }, proof: { ...proof, account: 'creator' } }),
    /professional/
  );
  assert.ok(
    check({ pin: ig, proof: { ...proof, businessManaged: true, scopes: [...proof.scopes, 'ads_read'] } })
  );
});

for (const format of ['reel', 'story']) {
  test(`Instagram ${format} requires the exact finished container and verified media before credit`, async () => {
    const story = format === 'story';
    if (!story) await claims.enroll(ig, [], []);
    const f = await approved();
    const { id, grant, video, save } = f;
    const clip = story ? fs.readFileSync('/fixture/story.mp4') : bytes;
    const media = story
      ? { id: 'story-file', path: 'http://localhost:4200/uploads/2030/02/02/' + 'b'.repeat(32) + '.mp4' }
      : file;
    const content = story ? '' : 'Synthetic caption';
    const selected = { ...ig, format };
    enable(selected);
    Object.assign(grant, {
      ...selected,
      original: story ? sha('fresh-story') : sha('original'),
      asset: sha(clip),
      bytes: clip.length,
      media: media.id,
      storageKey: media.path.split('/uploads/')[1],
      copy: sha(content),
      credit: '',
      rightsUntil: grant.publishAt + 610000,
      windowEnd: grant.publishAt + 600000,
      settings: {
        direct_upload: 'v1',
        __type: 'instagram',
        post_type: story ? 'story' : 'post',
        made_with_ai: true,
      },
      ...(story ? { story: { separate: true, unused: false, companion: null } } : {}),
    });
    await edit(id, {
      integrationId: ig.connection,
      image: JSON.stringify([media]),
      content,
      settings: JSON.stringify(grant.settings),
    });
    save();
    replace(video, clip);
    const container = story ? '99112' : '99111';
    const release = story ? '99212' : '99211';
    const link = story
      ? `https://www.instagram.com/stories/sample/${release}/`
      : 'https://www.instagram.com/reel/Sample_1/';
    const calls = { start: 0, transfer: 0, publish: 0, polls: 0 };
    let mode = 'processing';
    const provider = new InstagramProvider();
    const factory = provider.directUpload;
    const proof = igProof();
    provider.directUpload = (ctx) =>
      factory(ctx, async (url, init) => {
        const u = new URL(url);
        const edge = u.pathname.slice('/v27.0/'.length);
        if (u.hostname === 'rupload.facebook.com') {
          assert.equal(u.pathname, `/ig-api-upload/v27.0/${container}`);
          assert.equal(init.headers.offset, '0');
          const chunks = [];
          for await (const chunk of init.body) chunks.push(chunk);
          assert.deepEqual(Buffer.concat(chunks), clip);
          calls.transfer++;
          return Response.json({ success: true });
        }
        assert.equal(u.hostname, 'graph.facebook.com');
        if (init.method === 'POST') {
          const form = init.body;
          assert.equal(form.has('video_url'), false);
          if (edge === `${ig.native}/media`) {
            calls.start++;
            assert.equal(form.get('media_type'), story ? 'STORIES' : 'REELS');
            assert.equal(form.get('upload_type'), 'resumable');
            assert.equal(form.get('caption'), story ? null : content);
            assert.equal(form.get('is_ai_generated'), 'true');
            return Response.json({
              id: container,
              uri: `https://rupload.facebook.com/ig-api-upload/v27.0/${container}`,
            });
          }
          assert.equal(edge, `${ig.native}/media_publish`);
          assert.equal(form.get('creation_id'), container);
          assert.equal(mode, 'finished');
          calls.publish++;
          return Response.json({ id: release });
        }
        if (edge === container) {
          calls.polls++;
          return Response.json({
            id: container,
            status_code: calls.publish
              ? 'PUBLISHED'
              : mode === 'processing'
              ? 'IN_PROGRESS'
              : 'FINISHED',
          });
        }
        if (edge.endsWith(story ? '/stories' : '/media')) {
          assert.equal(edge, `${ig.native}/${story ? 'stories' : 'media'}`);
          return Response.json({ data: [{ id: mode === 'missing' ? '777' : release }] });
        }
        assert.equal(edge, release);
        return Response.json({
          id: release,
          owner: { id: mode === 'other' ? '777' : ig.native },
          media_type: 'VIDEO',
          media_product_type: mode === 'feed' ? 'FEED' : story ? 'STORY' : 'REELS',
          permalink: link,
          is_ai_generated: true,
          timestamp: new Date(grant.publishAt + 65000).toISOString(),
        });
      });
    const { api, worker, starts } = harness(provider, proof);
    const clock = Date.now;
    let now = grant.publishAt;
    try {
      process.env.POSTIZ_DIRECT_DISPATCH = 'v1';
      await api.changePostStatus(org, id, { status: 'schedule' });
      assert.equal(starts.length, 1);
      Date.now = () => now;
      proof.quota.checkedAt = now;
      const list = await worker.getPostsList(org.id, id);
      const channel = list[0].integration;
      const [pending] = await worker.postSocialPending(channel, list);
      const check = () => worker.checkPostStatus(channel, pending.pendingData);
      const finalize = () => worker.finalizePost(channel, pending.pendingData);
      assert.equal((await check()).status, 'ready');
      await finalize();
      assert.equal((await check()).status, 'pending');
      mode = 'finished';
      assert.equal((await check()).status, 'pending');
      assert.equal(calls.polls, 1);
      assert.equal(calls.publish, 0);
      now += 61000;
      proof.quota.checkedAt = now;
      assert.equal((await check()).status, 'ready');
      await finalize();
      assert.equal(calls.publish, 1);
      for (mode of ['missing', 'other', 'feed']) {
        now += 61000;
        proof.quota.checkedAt = now;
        assert.equal((await check()).status, 'pending');
        assert.equal((await get(id)).releaseId, null);
      }
      mode = 'ok';
      now += 61000;
      proof.quota.checkedAt = now;
      const result = await check();
      assert.deepEqual(result, { status: 'completed', postId: release, releaseURL: link });
      await worker.updatePost(id, release, link);
      assert.equal((await get(id)).publishedAt.getTime(), grant.publishAt + 65000);
      assert.deepEqual(calls, { start: 1, transfer: 1, publish: 1, polls: 6 });
    } finally {
      Date.now = clock;
      delete process.env.POSTIZ_DIRECT_DISPATCH;
    }
  });
}

test('Page readback recognizes provider relative paths and zoned timestamps only', () => {
  const { reelPermalink, publishedTime } = load(`${lib}/integrations/social/meta.direct.inspect`);
  assert.equal(reelPermalink('/reel/987/', '987'), 'https://www.facebook.com/reel/987/');
  assert.equal(
    reelPermalink('https://www.facebook.com/reel/987', '987'),
    'https://www.facebook.com/reel/987'
  );
  for (const link of [
    null,
    '',
    '/reel/123/',
    '/reel/987/?a',
    '/reel/987/\\n',
    '//example.invalid/reel/987/',
    '/videos/987/',
  ]) {
    assert.equal(reelPermalink(link, '987'), null);
  }
  const expected = '2030-01-01T00:00:00.000Z';
  for (const time of [
    Date.parse(expected) / 1000,
    expected,
    '2030-01-01T08:00:00+0800',
    '2030-01-01T08:00:00+08:00',
  ]) {
    assert.equal(publishedTime(time).toISOString(), expected);
  }
  for (const time of [
    null,
    0,
    -1,
    Date.parse(expected),
    '2030-01-01T08:00:00',
    '2030-02-30T00:00:00Z',
    'invalid',
  ]) {
    assert.equal(publishedTime(time), null);
  }
});

test('Graph inspection is read-only, pins both identities and exposes no authorization in diagnostics', async () => {
  const { inspectMeta, pageCredential } = load(`${lib}/integrations/social/meta.direct.inspect`);
  const scopes = [
    'pages_show_list',
    'pages_read_engagement',
    'pages_manage_posts',
    'instagram_basic',
    'instagram_content_publish',
  ];
  const login = {
    rootInternalId: '70000',
    refreshToken: 'fixture-user',
    tokenExpiration: new Date(Date.now() + 600000),
  };
  let wrong = '',
    calls = [];
  const wire = async (input, init) => {
    const url = new URL(input);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(url.origin, 'https://graph.facebook.com');
    assert.equal(url.searchParams.has('access_token'), false);
    assert.ok(!init.headers.Authorization.includes('___'));
    const path = url.pathname.slice('/v27.0/'.length);
    calls.push(path);
    if (path === 'debug_token') {
      const user = url.searchParams.get('input_token') === 'fixture-user';
      return Response.json({
        data: {
          app_id: wrong === 'app' ? '1' : '60000',
          user_id: '70000',
          is_valid: true,
          type: user ? 'USER' : 'PAGE',
          scopes,
          expires_at: 0,
          data_access_expires_at: wrong === 'expired' ? 1 : 0,
        },
      });
    }
    if (path === 'me')
      return Response.json({
        id: wrong === 'page' ? '3' : pin.native,
        instagram_business_account: { id: ig.native },
      });
    if (path === 'me/accounts')
      return Response.json({
        data: [{ id: pin.native, tasks: wrong === 'task' ? [] : ['CREATE_CONTENT'] }],
      });
    if (path.endsWith('/video_reels')) return Response.json({ data: [{ id: '987' }] });
    if (path.endsWith('/published_posts'))
      return Response.json({
        data: [],
        ...(wrong === 'incomplete' ? { paging: { next: 'https://example.invalid' } } : {}),
      });
    if (path === '987')
      return Response.json({
        id: '987',
        from: { id: pin.native },
        status: {
          video_status: 'ready',
          publishing_phase: {
            status: 'completed',
            publish_status: 'published',
            publish_time: Math.floor(Date.now() / 1000),
          },
        },
        permalink_url: 'https://www.facebook.com/reel/987/',
        is_ai_generated: true,
      });
    if (path === ig.native) return Response.json({ id: ig.native, account_type: 'BUSINESS' });
    if (path.endsWith('/content_publishing_limit'))
      return Response.json({ data: [{ config: { quota_total: 100 }, quota_usage: 5 }] });
    if (path.endsWith('/media')) return Response.json({ data: [] });
    throw new Error('unexpected read');
  };
  process.env.FACEBOOK_APP_ID = '60000';
  process.env.FACEBOOK_APP_SECRET = 'fixture-only';
  try {
    const inspect = () => inspectMeta('fixture-page', pin, login, wire);
    await assert.rejects(
      inspectMeta('fixture-page', pin, login, async () =>
        Response.json({ error: { code: 4 } }, { status: 400, headers: { 'Retry-After': '240' } }), true),
      (err) => err.seconds === 240
    );
    const valid = await inspect();
    assert.equal(valid.proof.disclosureSupported, true);
    assert.equal(valid.flags.current, true);
    assert.equal(valid.flags.scopes, true);
    assert.equal(valid.proof.quota.used, 0);
    assert.doesNotMatch(JSON.stringify(valid), /fixture-|Authorization|https:/);
    for (wrong of ['app', 'page']) {
      calls = [];
      assert.equal((await inspect()).proof, null);
      assert.equal(calls.includes('me/accounts'), false);
    }
    wrong = 'task';
    assert.equal((await inspect()).flags.canCreate, false);
    wrong = 'expired';
    assert.equal((await inspect()).flags.current, false);
    wrong = 'incomplete';
    assert.equal((await inspect()).flags.capacityKnown, false);
    wrong = '';
    const linked = await inspectMeta('fixture-page___fixture-user', ig, login, wire);
    assert.equal(linked.flags.professional, true);
    assert.equal(linked.flags.used, 5);
    assert.equal(linked.flags.businessLoginVerified, false);
    assert.equal(linked.proof, null);
    assert.equal(pageCredential('instagram', 'fixture-page___fixture-user'), 'fixture-page');
    assert.throws(() => pageCredential('instagram', 'standalone'));
    assert.throws(() => pageCredential('facebook', 'fixture-page___fixture-user'));
    const rejected = await inspectMeta('fixture-page', pin, login, async () =>
      Response.json({ error: { code: 100, message: 'fixture-sensitive' } }, { status: 400 })
    );
    assert.deepEqual(rejected.codes, { pageGrant: 100 });
    assert.doesNotMatch(JSON.stringify(rejected), /fixture-/);
  } finally {
    delete process.env.FACEBOOK_APP_ID;
    delete process.env.FACEBOOK_APP_SECRET;
  }
});

test('composer opts in explicitly, retains a held choice and locks saved drafts', async () => {
  const { JSDOM } = load('jsdom');
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  global.window = dom.window;
  global.document = dom.window.document;
  global.HTMLElement = dom.window.HTMLElement;
  const React = load('react');
  const { useForm, useFormContext, FormProvider } = load('react-hook-form');
  const { render, fireEvent, act, cleanup } = load('@testing-library/react');
  const h = React.createElement;
  const existing = {};
  const overrides = {
    '@gitroom/frontend/components/launches/helpers/use.values': { useSettings: useFormContext },
    '@gitroom/frontend/components/launches/helpers/use.integration': {
      useIntegration: () => ({ integration: { id: 'fb' } }),
    },
    '@gitroom/frontend/components/launches/helpers/use.existing.data': {
      useExistingData: () => existing,
    },
    '@gitroom/helpers/utils/custom.fetch': {
      useFetch: () => async (url) => {
        assert.equal(url, '/posts/direct-upload/fb');
        return { ok: true, json: () => web.directFormats(org, 'fb') };
      },
    },
  };
  const restore = [];
  for (const [name, exports] of Object.entries(overrides)) {
    const path = load.resolve(name);
    const prior = require.cache[path];
    restore.push(() => (prior ? (require.cache[path] = prior) : delete require.cache[path]));
    require.cache[path] = { exports, loaded: true };
  }
  try {
    const { DirectUpload } = load('@gitroom/frontend/components/new-launch/providers/direct-upload');
    let form;
    function App() {
      form = useForm({ defaultValues: { post_type: 'post' } });
      return h(FormProvider, form, h(DirectUpload));
    }
    enable(pin);
    const ui = render(h(App));
    const toggle = await ui.findByRole('checkbox');
    assert.equal(toggle.checked, false);
    assert.equal(form.getValues().direct_upload, undefined);
    fireEvent.click(toggle);
    assert.equal(form.getValues().direct_upload, 'v1');
    act(() => form.setValue('post_type', 'story'));
    assert.match(ui.container.textContent, /on hold/);
    assert.equal(form.getValues().direct_upload, 'v1');
    fireEvent.click(toggle);
    assert.equal(form.getValues().direct_upload, undefined);
    existing.integration = 'fb';
    act(() => form.setValue('post_type', 'post'));
    assert.equal(ui.queryByRole('checkbox'), null);
    act(() => form.setValue('direct_upload', 'v1'));
    assert.match(ui.container.textContent, /requires approval/);
    assert.equal(ui.queryByRole('checkbox'), null);
  } finally {
    cleanup();
    restore.forEach((fn) => fn());
    dom.window.close();
  }
});

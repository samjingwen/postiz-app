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
  'libraries',
  'apps/backend/src',
  'apps/frontend/src',
  'apps/orchestrator/src',
]) {
  fs.cpSync(`/fixture/${dir}`, `${root}/${dir}`, { recursive: true });
}
process.chdir(root);
const load = createRequire(`${root}/test.cjs`);
const paths = { ...load('./tsconfig.base.json').compilerOptions.paths, '@prisma/client': ['client'] };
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
const { DirectRepository } = load(`${lib}/database/prisma/posts/direct.repository`);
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
const direct = new DirectDelivery(new DirectRepository(db));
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

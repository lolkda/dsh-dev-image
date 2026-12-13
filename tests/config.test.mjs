import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const dockerfile = read('Dockerfile');
const defaultPlugins = '@lolkda/dsh-web-lan@latest';

// 基础镜像必须写死精确版本：`node:24` 会随 registry 漂移，安全修复无法审计。
for (const path of ['Dockerfile', 'tests/Dockerfile']) {
  test(`${path}: Node base is pinned to a patched trixie release`, () => {
    const match = read(path).match(/^FROM node:(\d+)\.(\d+)\.(\d+)-trixie-slim(?:\s+AS\s+\S+)?$/m);
    assert.ok(match, `${path}: Node base must use an exact trixie-slim release tag`);
    const [major, minor, patch] = match.slice(1, 4).map(Number);
    const atLeastSecurityFloor = major > 24
      || (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)));
    assert.ok(atLeastSecurityFloor,
      `${path}: Node ${major}.${minor}.${patch} predates the 24.22.3 security release required by DSH`);
  });
}

test('Python base is pinned to a Python 3.13 trixie release', () => {
  const match = dockerfile.match(/^FROM python:(\d+)\.(\d+)\.(\d+)-slim-trixie$/m);
  assert.ok(match, 'Python base must use an exact trixie-slim release tag');
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  assert.equal(major, 3, `Python base must stay on the 3.x line, got ${major}.${minor}.${patch}`);
  assert.equal(minor, 13, `Python base must be 3.13, got ${major}.${minor}.${patch}`);
  assert.ok(patch >= 17, `Python ${major}.${minor}.${patch} predates the 3.13.17 security release`);
});

test('all image stages use Debian 13 trixie for glibc 2.41', () => {
  for (const path of ['Dockerfile', 'tests/Dockerfile']) {
    assert.doesNotMatch(read(path), /bookworm/i, `${path} still references bookworm`);
  }
  assert.match(dockerfile, /^FROM python:3\.13\.17-slim-trixie$/m);
  assert.match(dockerfile, /^FROM node:24\.22\.3-trixie-slim AS src-node$/m);
  assert.match(dockerfile, /^FROM rust:1\.98\.1-slim-trixie AS src-rust$/m);
});

test('build and image smoke assert glibc 2.41', () => {
  const body = dockerfile.match(/\$sh '([^']+)'/)?.[1] ?? '';
  const assertion = 'test "$(getconf GNU_LIBC_VERSION)" = "glibc 2.41"';
  assert.ok(body.includes(assertion), 'Build smoke does not assert glibc 2.41');
  assert.ok(read('tests/image-smoke.sh').includes(assertion), 'Image smoke does not assert glibc 2.41');
});

test('build and container smoke assert the exact pinned Python version', () => {
  const version = dockerfile.match(/^FROM python:(\d+\.\d+\.\d+)-slim-trixie$/m)?.[1];
  assert.ok(version, 'Missing exact Python base version');
  const assertion = `test "$(python -V 2>&1)" = "Python ${version}"`;
  const body = dockerfile.match(/\$sh '([^']+)'/)?.[1] ?? '';
  assert.ok(body.includes(assertion), `Build smoke does not assert Python ${version}`);
  const smoke = read('tests/image-smoke.sh');
  assert.ok(smoke.includes(assertion), `Image smoke does not assert Python ${version}`);
});

test('Python stdlib native modules load before runtime', () => {
  const body = dockerfile.match(/\$sh '([^']+)'/)?.[1] ?? '';
  const importCheck = 'python -c "import bz2, ctypes, lzma, sqlite3, ssl, uuid"';
  for (const [label, source] of [['Build smoke', body], ['Image smoke', read('tests/image-smoke.sh')]]) {
    assert.ok(source.includes(importCheck), `${label} does not load the required stdlib native modules`);
  }
});

test('image defaults to the current Java LTS line', () => {
  assert.match(dockerfile, /^ARG JDK_VERSION=25$/m);
});

test('image does not install the unused X11 and font stack', () => {
  const apt = dockerfile.match(
    /apt-get install -y --no-install-recommends \\\n([\s\S]*?)gh;/,
  )?.[1] ?? '';
  assert.ok(apt, 'Missing main apt-get install list');
  const packages = apt.replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);
  for (const pkg of [
    'libfreetype6',
    'fontconfig',
    'libx11-6',
    'libxext6',
    'libxrender1',
    'libxi6',
    'libxtst6',
  ]) {
    assert.ok(!packages.includes(pkg), `unused GUI package remains: ${pkg}`);
  }
});

test('image drops redundant interactive tools but keeps binary inspection and paging', () => {
  const apt = dockerfile.match(
    /apt-get install -y --no-install-recommends \\\n([\s\S]*?)gh;/,
  )?.[1] ?? '';
  assert.ok(apt, 'Missing main apt-get install list');
  const packages = apt.replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean);
  for (const pkg of ['tree', 'fd-find', 'vim', 'man-db']) {
    assert.ok(!packages.includes(pkg), `redundant interactive package remains: ${pkg}`);
  }
  for (const pkg of ['file', 'xxd', 'less']) {
    assert.ok(packages.includes(pkg), `required inspection package was dropped: ${pkg}`);
  }
  assert.doesNotMatch(dockerfile, /ln -sfn \/usr\/bin\/fdfind/,
    'fd symlink must be removed with fd-find');
});

test('image defaults contain the shared plugin list', () => {
  const expression = dockerfile.match(/^\s*DSH_PLUGINS=(.+)$/m)?.[1];
  assert.ok(expression, 'Missing image plugin defaults');
  const value = expression.startsWith('"') ? JSON.parse(expression) : expression;
  assert.equal(value, defaultPlugins);
});

// 默认插件用 @latest 跟随发行：只写包名时 pnpm 会沿用 profile 里已登记的 spec，
// 重启不会升级，所以 spec 必须显式带 @latest 而不是省略版本。
const pluginDefaults = [
  ['Dockerfile', dockerfile],
  ['compose.yml', read('compose.yml')],
  ['compose.bridge.yml', read('compose.bridge.yml')],
];
const pinnedSpecs = /@lolkda\/dsh-web-lan@\d/;
for (const [path, source] of pluginDefaults) {
  test(`${path}: default plugin spec is @latest so every startup re-resolves the registry`, () => {
    assert.match(source, /@lolkda\/dsh-web-lan@latest/);
    assert.doesNotMatch(source, /dsh-auto-thinking-levels/);
    assert.doesNotMatch(source, pinnedSpecs);
  });
}

test('plugin installation defaults to the official npm registry and stays overridable', () => {
  assert.match(dockerfile, /DSH_PLUGIN_REGISTRY=https:\/\/registry\.npmjs\.org/);
  for (const path of ['compose.yml', 'compose.bridge.yml']) {
    const source = read(path);
    assert.match(source, /DSH_PLUGIN_REGISTRY: \$\{DSH_PLUGIN_REGISTRY-https:\/\/registry\.npmjs\.org\}/);
    const expression = source.match(/^\s+DSH_PLUGIN_REGISTRY:\s*(.+)$/m)?.[1];
    assert.ok(expression, `${path}: missing DSH_PLUGIN_REGISTRY expression`);
    for (const [value, expected] of [[undefined, 'https://registry.npmjs.org'], ['', '']]) {
      const env = { ...process.env };
      delete env.DSH_PLUGIN_REGISTRY;
      if (value !== undefined) env.DSH_PLUGIN_REGISTRY = value;
      const result = spawnSync('bash', ['--noprofile', '--norc', '-c', `printf '%s' "${expression}"`], {
        cwd: root, env, encoding: 'utf8', timeout: 10_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, expected, `${path}: DSH_PLUGIN_REGISTRY=${JSON.stringify(value) ?? 'unset'}`);
    }
  }
});

// 这些是轻量配置 contract；真实权限、YAML 展开和完整镜像另在 Docker CI 中验证。
for (const path of ['compose.yml', 'compose.bridge.yml']) {
  const source = read(path);
  const expression = source.match(/^\s+DSH_PLUGINS:\s*(.+)$/m)?.[1];
  assert.ok(expression, `${path}: missing DSH_PLUGINS expression`);

  for (const value of [undefined, '', '@example/plugin@1']) {
    test(`${path}: plugin default respects ${JSON.stringify(value) ?? 'unset'}`, () => {
      const env = { ...process.env };
      delete env.DSH_PLUGINS;
      if (value !== undefined) env.DSH_PLUGINS = value;
      const result = spawnSync('bash', ['--noprofile', '--norc', '-c', `printf '%s' "${expression}"`], {
        cwd: root, env, encoding: 'utf8', timeout: 10_000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, value ?? defaultPlugins);
    });
  }

  test(`${path}: Dockerfile owns toolchain version defaults`, () => {
    assert.doesNotMatch(source, /^\s+(GO_VERSION|JDK_VERSION|DSH_VERSION|PNPM_VERSION|TYPESCRIPT_VERSION|TSX_VERSION|USER_UID|USER_GID):/m);
  });

  test(`${path}: root-only identity with Docker defaults and only extra ptrace`, () => {
    assert.match(source, /^\s+user: "0:0"$/m);
    assert.doesNotMatch(source, /^\s+AGENT_(UID|GID):/m);
    const caps = source.match(/cap_add:\n((?:\s+(?:#.*|- [A-Z_]+)\n)+)/)?.[1] ?? '';
    assert.deepEqual([...caps.matchAll(/- ([A-Z_]+)/g)].map(match => match[1]).sort(), ['SYS_PTRACE']);
    assert.doesNotMatch(source, /^\s*cap_drop:/m);
    assert.match(source, /no-new-privileges:true/);
    assert.doesNotMatch(source, /privileged:\s*true/);
  });
}

const smoke = dockerfile.match(/for sh in ((?:"bash [^"]+"\s*)+); do/);
assert.ok(smoke, 'Missing build-time shell smoke checks');
for (const [index, match] of [...smoke[1].matchAll(/"bash ([^"]+)"/g)].entries()) {
  test(`build smoke shell ${index + 1}: a failed command cannot be hidden by success`, () => {
    // 不读取本机用户 profile；只验证镜像所选 Bash flags 的错误传播语义。
    const flags = match[1].replace('l', '');
    const result = spawnSync('bash', ['--noprofile', '--norc', flags, 'false; printf HIDDEN_FAILURE'], {
      cwd: root, encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.notEqual(result.status, 0, `Flags ${match[1]} hide a failed toolchain command`);
    assert.equal(result.stdout, '');
  });
}

const userCliDefaults = {
  npm_config_prefix: '/app/.home/.local',
  PNPM_HOME: '/app/.home/.local/share/pnpm',
  YARN_PREFIX: '/app/.home/.local',
  YARN_GLOBAL_FOLDER: '/app/.home/.local/share/yarn/global',
  PYTHONUSERBASE: '/app/.home/.local',
  UV_TOOL_DIR: '/app/.home/.local/share/uv/tools',
  UV_TOOL_BIN_DIR: '/app/.home/.local/bin',
  CARGO_INSTALL_ROOT: '/app/.home/.local',
  GOBIN: '/app/.home/.local/bin',
};
for (const [key, expected] of Object.entries(userCliDefaults)) {
  test(`image exposes persistent ${key} even for direct docker exec`, () => {
    const expression = dockerfile.match(new RegExp(`^(?:ENV\\s+|\\s+)${key}=(\\S+)`, 'm'))?.[1];
    assert.equal(expression, expected);
  });
}

test('user CLI defaults cannot redirect build-time installation of pinned image tools', () => {
  const bootstrap = dockerfile.indexOf('npm install -g "@deepseek-ai/dsh@${DSH_VERSION}"');
  const userDefaults = dockerfile.search(/^(?:ENV\s+|\s+)npm_config_prefix=/m);
  assert.ok(bootstrap >= 0);
  assert.ok(userDefaults > bootstrap, 'User CLI prefix must be enabled only after the image toolchain is installed');
});

// 回归点：删除预装、取消版本锁定，或把安装移到运行时 prefix/镜像源之后。
for (const [name, versionArg] of [['typescript', 'TYPESCRIPT_VERSION'], ['tsx', 'TSX_VERSION']]) {
  test(`image preinstalls pinned ${name} before runtime package-manager defaults`, () => {
    const version = dockerfile.match(new RegExp(`^ARG ${versionArg}=(\\S+)$`, 'm'))?.[1] ?? '';
    assert.match(version, /^\d+\.\d+\.\d+$/, `Missing pinned ${versionArg}`);
    const source = dockerfile.replace(/\\\r?\n\s*/g, ' ');
    const spec = `"${name}@\${${versionArg}}"`;
    const install = source.split(/[;\n]/).find(command => /\bnpm install -g\b/.test(command) && command.includes(spec));
    assert.ok(install, `Missing global installation of ${spec}`);
    for (const setting of ['npm_config_registry=', 'npm_config_prefix=']) {
      assert.ok(source.indexOf(setting) > source.indexOf(install), `${name} must be installed before ${setting}`);
    }
  });
}

for (const command of ['tsc --version', 'tsx --version']) {
  test(`build smoke checks ${command} in both shell modes`, () => {
    const body = dockerfile.match(/\$sh '([^']+)'/)?.[1] ?? '';
    assert.ok(body.includes(command), `Missing build-time ${command}`);
  });
}

test('image provides persistent HOME even for docker exec', () => {
  assert.match(dockerfile, /\bHOME=\/app\/\.home\b/);
});

for (const path of ['Dockerfile', 'tests/Dockerfile']) {
  test(`${path}: root account and default exec share the persistent HOME`, () => {
    const source = read(path);
    assert.match(source, /sed -i '[^']+' \/etc\/passwd/);
    assert.match(source, /test "\$\(getent passwd root \| cut -d: -f6-7\)" = \/app\/\.home:\/bin\/bash/);
    assert.doesNotMatch(source, /\busermod\b/);
    assert.match(source, /^USER 0:0$/m);
    assert.doesNotMatch(source, /USER_UID|USER_GID|agent:agent|\b(?:useradd|groupadd)\b/);
  });
  test(`${path}: build-time account edit preserves identities and unrelated users`, () => {
    const expression = read(path).match(/sed -i '([^']+)' \/etc\/passwd/)?.[1];
    assert.ok(expression, 'Missing offline root account transformation');
    for (const oldHome of ['/root', '/existing/home']) {
      const otherAccounts = 'node:x:1000:1000:Node:/home/node:/bin/sh\notherroot:x:0:0:Other:/other:/bin/sh\n';
      const input = `root:x:0:0:Root User:${oldHome}:/bin/sh\n${otherAccounts}`;
      const result = spawnSync('sed', [expression], { input, encoding: 'utf8', timeout: 10_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `root:x:0:0:Root User:/app/.home:/bin/bash\n${otherAccounts}`);
    }
  });
}

test('runtime never rewrites owners or switches accounts', () => {
  const commands = read('entrypoint.sh').split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  assert.doesNotMatch(commands, /\b(?:chown|usermod|groupmod|setpriv|sudo)\b/);
});

for (const path of ['Dockerfile', 'tests/Dockerfile']) {
  test(`${path}: persistent HOME has no alternate compatibility alias`, () => {
    assert.doesNotMatch(read(path), /\bln\s+-s\s+\/app\/\.home\s/);
  });
}

test('pnpm store does not depend on an ephemeral user config file', () => {
  assert.match(dockerfile, /PNPM_CONFIG_STORE_DIR=\/app\/\.cache\/pnpm-store/);
});

test('Maven has an actual localRepository setting, not only an unused environment name', () => {
  assert.match(dockerfile, /<localRepository>\$\{env\.MAVEN_CONFIG\}\/repository<\/localRepository>/);
});

test('login shell only restores PATH; state initialization belongs to the entrypoint', () => {
  assert.doesNotMatch(dockerfile, /01-dsh-app-dirs\.sh/);
});

test('startup checks do not mistake a previous latest image for this revision', () => {
  const source = read('.github/workflows/verify-layout.yml');
  assert.doesNotMatch(source, /workflow_run:|docker pull .*:latest/);
  assert.match(source, /tests\/container-runtime\.sh/);
});


test('Docker builds configure a registry mirror without weakening candidate validation', () => {
  for (const path of ['.github/workflows/verify-layout.yml', '.github/workflows/build.yml']) {
    const source = read(path);
    assert.match(source, /buildkitd-config-inline:/, `${path} is missing BuildKit registry configuration`);
    assert.match(source, /\[registry\."docker\.io"\]/, `${path} does not target Docker Hub`);
    assert.match(source, /mirrors = \["mirror\.gcr\.io"\]/, `${path} is missing the configured mirror`);
  }
});

const buildWorkflow = read('.github/workflows/build.yml');
const buildJob = buildWorkflow.match(/^  build:\n([\s\S]*?)(?=^  publish:)/m)?.[1] ?? '';

for (const [arch, expectedRunner] of [['amd64', 'ubuntu-latest'], ['arm64', 'ubuntu-24.04-arm']]) {
  test(`CI selects a native runner for ${arch}`, () => {
    // 只解析当前 workflow 使用的条件表达式；这是配置契约，不模拟 GitHub 调度。
    const selector = buildJob.match(/^    runs-on: \$\{\{ matrix\.arch == '([^']+)' && '([^']+)' \|\| '([^']+)' \}\}$/m);
    assert.ok(selector, 'Missing architecture-based runner selection');
    const [, selectedArch, matchingRunner, fallbackRunner] = selector;
    assert.equal(arch === selectedArch ? matchingRunner : fallbackRunner, expectedRunner);
  });
}

test('native image jobs need no QEMU and preserve platform-specific caches', () => {
  assert.doesNotMatch(buildJob, /setup-qemu-action/);
  assert.match(buildJob, /^          platforms: linux\/\$\{\{ matrix\.arch \}\}$/m);
  assert.match(buildJob, /^          cache-from: type=gha,scope=image-\$\{\{ matrix\.arch \}\}$/m);
  assert.match(buildJob, /^          cache-to: type=gha,scope=image-\$\{\{ matrix\.arch \}\},mode=max$/m);
  assert.match(buildJob, /^      fail-fast: false$/m);
});

test('CI keeps amd64-only PRs and both release architectures', () => {
  const matrix = buildJob.match(/^        arch: \$\{\{ github\.event_name == 'pull_request' && fromJSON\('([^']+)'\) \|\| fromJSON\('([^']+)'\) \}\}$/m);
  assert.ok(matrix, 'Missing PR/release architecture selection');
  assert.deepEqual(JSON.parse(matrix[1]), ['amd64']);
  assert.deepEqual(JSON.parse(matrix[2]), ['amd64', 'arm64']);
});

test('publication depends on tests of the loaded candidate and immutable digests', () => {
  const source = read('.github/workflows/build.yml');
  assert.match(source, /load:\s*true/);
  const permissions = buildJob.indexOf('run: bash tests/container-runtime.sh dsh-dev-image:ci');
  const toolchains = buildJob.indexOf('run: bash tests/image-smoke.sh dsh-dev-image:ci');
  const push = buildJob.indexOf('docker push "$ref"');
  assert.ok(permissions >= 0 && toolchains > permissions && push > toolchains,
    'Both candidate validation steps must precede pushing the tested image');
  assert.match(source, /\n  publish:\n\s+needs: build/);
  assert.match(source, /test -s "\$DIGEST_DIR\/amd64\.txt"/);
  assert.match(source, /test -s "\$DIGEST_DIR\/arm64\.txt"/);
  assert.match(source, /imagetools create/);
});

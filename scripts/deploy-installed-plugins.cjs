const fs = require('fs');
const path = require('path');

const cliArgs = process.argv.slice(2);
const pluginsToDeploy = cliArgs.length > 0 ? cliArgs : ['dev-toys', 'media-converter', 'ocr-recognizer', 'markdown-editor', 'screen-pin'];
const appDataRoot = process.env.APPDATA || path.join(process.env.USERPROFILE, 'AppData', 'Roaming');

/**
 * 豆角工具箱在不同运行方式下 userData 目录不同：
 * - 打包安装版：%APPDATA%\doujiao\plugins
 * - 开发模式（electron .）：%APPDATA%\@doujiao\host\plugins
 * 逐个探测所有存在的 plugins 目录，按运行中（lockfile 新鲜）优先排序后全部部署。
 */
function collectPluginRoots() {
  const roots = new Map();
  const add = (dir, name, canonical) => {
    // 只认豆角自己的 userData，避免误伤其它 Electron 应用（DingTalk/Notepad++ 也有 plugins 目录）
    const isDoujiao = name === 'doujiao' || name.startsWith('doujiao-') || (name === 'host' && path.basename(path.dirname(dir)) === '@doujiao');
    if (!isDoujiao) return;
    const plugins = path.join(dir, 'plugins');
    if (!fs.existsSync(plugins)) return;
    let stamp = 0;
    try {
      stamp = fs.statSync(path.join(dir, 'lockfile')).mtimeMs;
    } catch {}
    // 非正式目录（xxx-test / pair-check 等临时 profile）只在正在运行时才部署
    if (!canonical && Date.now() - stamp > 24 * 60 * 60 * 1000) return;
    roots.set(plugins, stamp);
  };

  add(path.join(appDataRoot, 'doujiao'), 'doujiao', true);
  add(path.join(appDataRoot, '@doujiao', 'host'), 'host', true);
  try {
    for (const entry of fs.readdirSync(appDataRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) add(path.join(appDataRoot, entry.name), entry.name, false);
    }
  } catch {}

  return [...roots.entries()].sort((a, b) => b[1] - a[1]).map(([dir]) => dir);
}

const pluginRoots = collectPluginRoots();
if (pluginRoots.length === 0) {
  console.error('[Deploy] 未找到任何豆角插件运行目录，请先启动一次豆角工具箱');
  process.exit(1);
}

if (cliArgs.includes('--list')) {
  console.log('[Deploy] 检测到的豆角运行目录:');
  for (const dir of pluginRoots) console.log('  -', dir);
  process.exit(0);
}

console.log('[Deploy] 目标运行目录:');
for (const dir of pluginRoots) console.log('  -', dir);

for (const appDataPluginsDir of pluginRoots) {
  for (const pluginId of pluginsToDeploy) {
    const pluginSrcDir = path.resolve(__dirname, '..', 'plugins', pluginId);
    const manifestPath = path.join(pluginSrcDir, 'manifest.json');
    const distDir = path.join(pluginSrcDir, 'dist');

    if (!fs.existsSync(manifestPath) || !fs.existsSync(distDir)) {
      console.warn(`[Deploy] 跳过 ${pluginId}: 缺少 manifest.json 或 dist 产物`);
      continue;
    }

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
    const version = manifest.version;

    const targetPluginDir = path.join(appDataPluginsDir, pluginId);
    const targetVersionDir = path.join(targetPluginDir, 'versions', version);

    // 先清空目标版本目录，避免旧 build 的 hashed 资源残留被缓存误用
    fs.rmSync(targetVersionDir, { recursive: true, force: true });
    fs.mkdirSync(targetVersionDir, { recursive: true });

    fs.copyFileSync(manifestPath, path.join(targetVersionDir, 'manifest.json'));
    fs.cpSync(distDir, path.join(targetVersionDir, 'dist'), { recursive: true });

    const stateJsonPath = path.join(targetPluginDir, 'state.json');
    let state = {
      activeVersion: version,
      lastUpdated: new Date().toISOString(),
      installedVersions: [version]
    };

    if (fs.existsSync(stateJsonPath)) {
      try {
        const existing = JSON.parse(fs.readFileSync(stateJsonPath, 'utf-8'));
        if (!existing.installedVersions?.includes(version)) {
          existing.installedVersions = [...(existing.installedVersions || []), version];
        }
        existing.activeVersion = version;
        existing.lastUpdated = new Date().toISOString();
        state = existing;
      } catch {}
    }

    fs.writeFileSync(stateJsonPath, JSON.stringify(state, null, 2), 'utf-8');
    console.log(`[Deploy] ✓ ${pluginId} v${version} → ${targetVersionDir}`);
  }
}

console.log('[Deploy] 全部新插件部署完成！重启豆角工具箱后生效。');

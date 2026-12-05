// The dose engine lives outside this app (packages/dose-engine) and is linked into node_modules
// by npm ("file:" dependency). Metro must watch its real folder and must not pick up the engine's
// own dev-only node_modules.
const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const engineRoot = path.resolve(projectRoot, '../../packages/dose-engine');
const escape = (p) => p.replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&');

const config = getDefaultConfig(projectRoot);
config.watchFolders = [...(config.watchFolders ?? []), engineRoot];
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, 'node_modules')];
config.resolver.unstable_enableSymlinks = true;
config.resolver.unstable_enablePackageExports = true;
const extraBlock = new RegExp(`^${escape(path.join(engineRoot, 'node_modules'))}(/.*)?$`);
const existing = config.resolver.blockList;
config.resolver.blockList = existing ? [].concat(existing, extraBlock) : extraBlock;

module.exports = config;

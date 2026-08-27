const path = require('path');
const fs = require('fs');

/**
 * TypescriptAliasPlugin
 *
 * 依据技术方案实现 Monorepo 源码直引：
 * 在 Webpack 初始化环境阶段（environment hook），扫描主项目 node_modules 下属于
 * Monorepo 的软链接包，解析其真实物理路径并读取 tsconfig.json 的 compilerOptions.paths，
 * 将相对别名转换为操作系统物理绝对路径后：
 *   1. 注入 compiler.options.resolve.alias（重定向拦截：import '@sdk/xxx' 直接命中源码）
 *   2. 追加到 TypeScript/Babel Loader 的 include 白名单（保证跨包源码可被正常转译）
 * 若未检测到 tsconfig.json，则安全降级，回退到默认加载逻辑（package.json -> dist）。
 */
class TypescriptAliasPlugin {
  constructor(options = {}) {
    // 显式指定的包名（用于软链接包）；未指定时自动扫描 node_modules 下的软链接包
    this.packages = options.packages || (options.targetPackage ? [options.targetPackage] : null);
  }

  apply(compiler) {
    compiler.hooks.environment.tap('TypescriptAliasPlugin', () => {
      const appRoot = compiler.context;
      const targetPackages = this.resolveTargetPackages(appRoot);
      const sourceDirs = [];

      for (const pkgName of targetPackages) {
        const linkPath = path.resolve(appRoot, 'node_modules', pkgName);

        // 动态定位物理路径：解析软链接，得到包在本地磁盘上的真实绝对路径
        let realPath;
        try {
          realPath = fs.realpathSync(linkPath);
        } catch (err) {
          console.warn(`\n\x1b[33m[TypescriptAliasPlugin]\x1b[0m 未找到包 ${pkgName}，跳过（${linkPath}）\n`);
          continue;
        }

        const tsconfigPath = path.resolve(realPath, 'tsconfig.json');

        // 安全降级：未检测到 tsconfig.json 时，回退到默认加载逻辑（package.json -> dist）
        if (!fs.existsSync(tsconfigPath)) {
          console.warn(
            `\n\x1b[33m[TypescriptAliasPlugin]\x1b[0m ${pkgName} 未检测到 tsconfig.json，降级回默认加载（dist）\n`
          );
          continue;
        }

        // 提取别名规则：读取并解析 compilerOptions.paths
        let tsconfig;
        try {
          tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf-8'));
        } catch (err) {
          console.warn(`\n\x1b[33m[TypescriptAliasPlugin]\x1b[0m 解析 ${tsconfigPath} 失败：${err.message}\n`);
          continue;
        }

        const paths = tsconfig.compilerOptions && tsconfig.compilerOptions.paths;
        if (!paths || typeof paths !== 'object') {
          continue;
        }

        compiler.options.resolve = compiler.options.resolve || {};
        compiler.options.resolve.alias = compiler.options.resolve.alias || {};

        Object.keys(paths).forEach((aliasKey) => {
          const aliasTargets = paths[aliasKey];
          if (!Array.isArray(aliasTargets) || !aliasTargets[0]) {
            return;
          }

          // 去掉通配符 '*'，得到精确别名前缀（@sdk/* -> @sdk）
          const cleanKey = aliasKey.replace(/\/\*$/, '');
          const targetRelative = aliasTargets[0].replace(/\/\*$/, '');

          // 路径绝对化：SDK 物理根路径 + paths 相对路径 = 源码目录物理绝对路径
          const absoluteTargetPath = path.resolve(realPath, targetRelative);

          // Alias 注入：动态写入 resolve.alias，实现重定向拦截
          compiler.options.resolve.alias[cleanKey] = absoluteTargetPath;
          sourceDirs.push(absoluteTargetPath);

          console.log(
            `\n\x1b[32m[TypescriptAliasPlugin]\x1b[0m 注入别名: ${cleanKey} -> ${absoluteTargetPath}\n`
          );
        });
      }

      // Loader 白名单扩展：把源码目录追加到 TS/Babel Loader 的 include
      if (sourceDirs.length) {
        this.injectLoaderIncludes(compiler, sourceDirs);
      }
    });
  }

  /**
   * 确定要处理的目标包：优先使用显式配置，否则自动扫描 node_modules 下的软链接包
   */
  resolveTargetPackages(appRoot) {
    if (this.packages && this.packages.length) {
      return this.packages;
    }

    const nodeModulesDir = path.resolve(appRoot, 'node_modules');
    const packages = [];
    if (!fs.existsSync(nodeModulesDir)) {
      return packages;
    }

    for (const entry of fs.readdirSync(nodeModulesDir)) {
      const entryPath = path.join(nodeModulesDir, entry);
      try {
        if (fs.lstatSync(entryPath).isSymbolicLink()) {
          packages.push(entry);
        }
      } catch (err) {
        // 忽略无法读取的条目
      }
    }
    return packages;
  }

  /**
   * 将源码目录追加到 TypeScript/Babel Loader 的 include 白名单
   */
  injectLoaderIncludes(compiler, sourceDirs) {
    const rules = (compiler.options.module && compiler.options.module.rules) || [];

    rules.forEach((rule) => {
      if (!this.isTsOrBabelRule(rule)) {
        return;
      }

      // 归一化 include 为数组，避免覆盖业务代码原有的白名单
      const includes = rule.include
        ? Array.isArray(rule.include)
          ? rule.include.slice()
          : [rule.include]
        : [];

      sourceDirs.forEach((dir) => {
        if (!includes.includes(dir)) {
          includes.push(dir);
        }
      });

      rule.include = includes;

      console.log(
        `\n\x1b[32m[TypescriptAliasPlugin]\x1b[0m 扩展 Loader include 白名单: ${includes.join(', ')}\n`
      );
    });
  }

  /**
   * 判断规则是否为 TS/Babel 转译规则（use 中包含 ts-loader 或 babel-loader）
   */
  isTsOrBabelRule(rule) {
    if (!rule.use) {
      return false;
    }

    const loaders = Array.isArray(rule.use) ? rule.use : [rule.use];

    return loaders.some((loader) => {
      const loaderName = typeof loader === 'string' ? loader : loader && loader.loader;
      return typeof loaderName === 'string' && /(ts-loader|babel-loader)/.test(loaderName);
    });
  }
}

module.exports = TypescriptAliasPlugin;

const path = require('path');
const fs = require('fs');
const ts = require('typescript');

function isWithinDirectory(directory, target) {
  const relative = path.relative(directory, target);
  return !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..';
}

/**
 * TypescriptAliasPlugin
 *
 * 依据技术方案实现 Monorepo 源码直引：
 * 在 Webpack 初始化环境阶段（environment hook），扫描主项目 node_modules 下属于
 * Monorepo 的软链接包，解析其真实物理路径并读取 tsconfig.json 的 compilerOptions.paths，
 * 将相对别名转换为操作系统物理绝对路径后：
 *   1. 注入 compiler.options.resolve.alias（重定向拦截：import '@sdk/xxx' 直接命中源码）
 *   2. 追加到 TypeScript/Babel Loader 的 include 白名单（保证跨包源码可被正常转译）
 * 若 SDK 缺少 tsconfig.json，则从 App 的 paths 反查别名和源码目录，再追加构建产物作为后备。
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

        if (!fs.existsSync(tsconfigPath)) {
          this.injectAliasesFromApp(compiler, pkgName, realPath, linkPath, sourceDirs);
          continue;
        }


        // 提取别名规则：通过 TypeScript Compiler API 读取配置
        let paths;
        let pathsBasePath;

        try {
          const configFile = ts.readConfigFile(
            tsconfigPath,
            ts.sys.readFile
          );

          // 检查文件读取错误
          if (configFile.error) {
            const message = ts.flattenDiagnosticMessageText(
              configFile.error.messageText,
              '\n'
            );

            console.warn(
              `[TypescriptAliasPlugin] 读取配置失败：${message}`
            );
            continue;
          }

          // 解析配置，包括 extends 继承
          const parsedConfig = ts.parseJsonConfigFileContent(
            configFile.config,
            ts.sys,
            path.dirname(tsconfigPath),
            undefined,
            tsconfigPath
          );

          // TS18003 表示没有匹配的输入文件，仍可使用有效的 paths。
          const blockingErrors = parsedConfig.errors.filter(error => error.code !== 18003);
          if (blockingErrors.length > 0) {
            const messages = blockingErrors
              .map(error =>
                ts.flattenDiagnosticMessageText(
                  error.messageText,
                  '\n'
                )
              )
              .join('\n');

            console.warn(
              `[TypescriptAliasPlugin] 配置解析失败：\n${messages}`
            );
            continue;
          }

          if (parsedConfig.errors.some(error => error.code === 18003)) {
            console.warn(
              `[TypescriptAliasPlugin] ${pkgName} 没有匹配的 TS 输入文件（TS18003），继续尝试 dist 回退`
            );
          }

          // 获取最终生效的 paths
          paths = parsedConfig.options.paths;
          pathsBasePath =
            parsedConfig.options.baseUrl ||
            parsedConfig.options.pathsBasePath ||
            path.dirname(tsconfigPath);

        } catch (err) {
          console.warn(
            `[TypescriptAliasPlugin] 解析配置失败：${err.message}`
          );
          continue;
        }

        // 检查是否存在有效的 paths
        if (!paths || typeof paths !== 'object') {
          continue;
        }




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
          const targetRelative = aliasTargets[0].replace(/\/?\*$/, '');

          // 路径绝对化
          const absoluteTargetPath = path.resolve(
            pathsBasePath,
            targetRelative
          );

          // Alias 注入：动态写入 resolve.alias，实现重定向拦截

          // 获取 SDK 构建产物目录
          const distDir = this.resolveDistDirectory(realPath);

          // Webpack 按顺序尝试源码和构建产物
          const aliasCandidates = [absoluteTargetPath];

          if (distDir && distDir !== absoluteTargetPath) {
            aliasCandidates.push(distDir);
          }

          compiler.options.resolve.alias[cleanKey] = aliasCandidates;

          // Loader 只处理源码，不处理已经编译的 dist
          sourceDirs.push(absoluteTargetPath);

          console.log(
            `[TypescriptAliasPlugin] 注入别名: ${cleanKey} -> ${aliasCandidates.join(', ')}`
          );
        });
      }

      // Loader 白名单扩展：把源码目录追加到 TS/Babel Loader 的 include
      if (sourceDirs.length) {
        this.injectLoaderIncludes(compiler, sourceDirs);
      }
    });
  }



  injectAliasesFromApp(compiler, pkgName, packageRoot, linkPath, sourceDirs) {
    const distDir = this.resolveDistDirectory(packageRoot);
    if (!distDir) {
      console.warn(`[TypescriptAliasPlugin] ${pkgName} 缺少 tsconfig.json，且未找到有效的构建入口`);
      return;
    }

    const configPath = path.join(compiler.context, 'tsconfig.json');
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = config.error ? undefined : ts.parseJsonConfigFileContent(
      config.config,
      ts.sys,
      compiler.context,
      undefined,
      configPath
    );
    const error = config.error ?? parsed.errors.find(diagnostic => diagnostic.code !== 18003);
    if (error) {
      const message = ts.flattenDiagnosticMessageText(error.messageText, '\n');
      console.warn(`[TypescriptAliasPlugin] 无法读取 App 的 paths：${message}`);
      return;
    }

    const { baseUrl, pathsBasePath, paths } = parsed.options;
    const appBase = baseUrl ?? pathsBasePath ?? compiler.context;
    let aliasFound = false;

    for (const [alias, targets] of Object.entries(paths ?? {})) {
      if (!/^[^*]+\/\*$/.test(alias) || !Array.isArray(targets)) {
        continue;
      }

      let sourceDir;
      let pointsToDist = false;
      for (const target of targets) {
        if (typeof target !== 'string' || !/^(?:\*|[^*]+[\\/]\*)$/.test(target)) {
          continue;
        }
        const targetDir = path.resolve(appBase, target.replace(/[\\/]?\*$/, ''));
        // 同时接受 App 中的物理路径和 node_modules 链接路径。
        const targetRoot = [linkPath, packageRoot].find(root => isWithinDirectory(root, targetDir));
        if (!targetRoot) {
          continue;
        }
        const packageDir = path.resolve(packageRoot, path.relative(targetRoot, targetDir));
        if (path.relative(distDir, packageDir) === '') {
          pointsToDist = true;
        } else if (!isWithinDirectory(distDir, packageDir)) {
          sourceDir ??= packageDir;
        }
      }
      if (!sourceDir && !pointsToDist) {
        continue;
      }

      const aliasKey = alias.slice(0, -2);
      const candidates = sourceDir ? [sourceDir, distDir] : [distDir];
      compiler.options.resolve ??= {};
      compiler.options.resolve.alias ??= {};
      compiler.options.resolve.alias[aliasKey] = candidates;
      if (sourceDir) {
        sourceDirs.push(sourceDir);
      }
      aliasFound = true;
      console.log(`[TypescriptAliasPlugin] ${pkgName} 缺少 tsconfig.json，从 App 的 paths 注入别名: ${aliasKey} -> ${candidates.join(', ')}`);
    }

    if (!aliasFound) {
      console.warn(`[TypescriptAliasPlugin] ${pkgName} 缺少 tsconfig.json，App 的 paths 中没有指向 SDK 源码或产物目录的别名`);
    }
  }

  /**
   * 根据 package.json 的 main 定位构建产物目录
   */
  resolveDistDirectory(packageRoot) {
    const packageJsonPath = path.resolve(
      packageRoot,
      'package.json'
    );

    if (!fs.existsSync(packageJsonPath)) {
      return null;
    }

    try {
      const packageJson = JSON.parse(
        fs.readFileSync(packageJsonPath, 'utf-8')
      );

      if (!packageJson.main) {
        return null;
      }

      const mainPath = path.resolve(
        packageRoot,
        packageJson.main
      );

      if (
        !fs.existsSync(mainPath) ||
        !fs.statSync(mainPath).isFile()
      ) {
        return null;
      }

      return path.dirname(mainPath);
    } catch (err) {
      console.warn(
        `[TypescriptAliasPlugin] 读取 Package 入口失败: ${err.message}`
      );
      return null;
    }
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

      // 原规则没有 include，说明没有通过 include 限定处理范围。
      // 保持原样，不能人为创建一个只包含 SDK 的白名单。
      if (rule.include === undefined) {
        console.log(
          '[TypescriptAliasPlugin] 原 Loader 规则没有 include，保持原有处理范围'
        );
        return;
      }

      // 保留原有 include 条件
      const includes = Array.isArray(rule.include)
        ? rule.include.slice()
        : [rule.include];

      // 追加 SDK 源码目录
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

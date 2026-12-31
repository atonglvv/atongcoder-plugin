# mini-lib

零依赖的纯 ESM JavaScript 小工具库，提供字符串、数组、校验、CSV、重试与日期相关的常用函数。

## 目录结构

```
workspace/
  package.json
  README.md
  src/
    strings.js    # slugify / truncate / formatBytes
    arrays.js     # paginate / groupBy / uniqBy
    validate.js   # clampRange / parsePort
    csv.js        # parseCsvLine / toCsvLine
    retry.js      # retrySync
    date.js       # addDays
  test/
    strings.test.js
    arrays.test.js
    validate.test.js
    csv.test.js
    retry.test.js
    date.test.js
```

## 运行测试

需要 Node.js ≥ 20，无构建步骤、无第三方依赖：

```bash
node --test test/
```

或：

```bash
npm test
```
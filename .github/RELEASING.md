# Rhemlet engine release refs / 引擎发布引用

The npm version and Git tag use different namespaces. For `@rhemlet/engine@0.12.2`, put the verified `rhemlet-engine-0.12.2.tgz`, `package-verification.json`, and `release-manifest.json` on the GitHub Release for **`v-rhemlet-0.12.2`**. Leave the historical `v0.12.2` tag and its assets untouched.

Run `publish.yml` from the same commit as the selected checkout and the branded tag. Selecting the branded tag for both refs also works when `main` has moved. The workflow checks the package identity and tag commit before touching npm; an already published version still requires the same verified archive before a dist-tag may change. The ownership change is never inferred from a matching version number.

npm 版本号和 Git 标签分开命名。发布 `@rhemlet/engine@0.12.2` 时，已验收的 `rhemlet-engine-0.12.2.tgz`、`package-verification.json` 与 `release-manifest.json` 应属于 **`v-rhemlet-0.12.2`** 的 GitHub Release。保留历史标签 `v0.12.2` 及其附件。

手动触发 `publish.yml` 时，工作流自身、所选源码和品牌标签须指向同一提交。即使 `main` 已向前推进，也可以把工作流和源码都选为该品牌标签。工作流会先校验包名和标签指向；版本已发布、只更新 npm dist-tag 时也须核对同一份验收包。

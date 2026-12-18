# Smanga Builder

Smanga Builder 根据指定的 Smanga 前后端提交生成 AMD64、ARM64 或双平台镜像，支持快速构建和完整构建。镜像可在宿主机测试，也可推送到 Docker Hub 和阿里云 ACR，再按两个平台的 digest 发布多架构索引。 [需求文档](../doc/smanga-builder-requirements.md)

## 部署

需要一台 x86-64 或 ARM64 Linux 主机，已安装 Docker Engine、Compose v2 和 Buildx。部署目录为本项目目录。

```sh
cp .env.example .env
mkdir -p secrets
docker info --format '{{.DockerRootDir}}'
```

在 `.env` 内设置至少 12 个字符的 `BUILDER_PASSWORD`。如果 Docker 数据目录为自定义路径，将实际路径写入 `DOCKER_DATA_ROOT`。默认用 GitHub 的 Smanga 前后端仓库，也可通过 `SMANGA_FRONTEND_REPO` 和 `SMANGA_BACKEND_REPO` 配置 HTTPS 地址。私有仓库的凭证由部署方写入 `secrets/git-credentials`，采用 Git `credential-store` 格式，文件权限设为 `0600`。每行一个带用户名和令牌的 HTTPS URL，带特殊字符的用户名和令牌使用百分号编码。对同一域名使用不同凭证时，在文件内保留仓库路径。 [Git 凭证文件](https://git-scm.com/docs/git-credential-store)

```sh
docker compose up -d --build
```

在 Docker 主机访问 `http://127.0.0.1:8787`，使用 `BUILDER_USER` 和 `BUILDER_PASSWORD` 登录。默认用户名为 `admin`。远程操作时，可转发管理端口和网页显示的测试端口，或对管理端配置 HTTPS 反向代理。管理端与测试端口默认绑定宿主机环回地址。Docker socket 授予构建器宿主机级权限，因此应限制管理端访问并仅构建可信仓库中的提交。 [Docker Engine 权限说明](https://docs.docker.com/engine/security/)

## 完整构建和测试

1. 分别选择前后端分支、标签，或输入 40 位提交 SHA。`HEAD` 表示对应仓库的默认分支。任务执行时解析完整提交 SHA，并将它们记录在任务详情与镜像标签元数据里。
2. 选择 AMD64、ARM64 或 Buildx 双平台，查看每个平台将在哪个节点原生执行或模拟执行。双平台任务只拉取一次两份源码，分别加载两个单平台产物。某个平台失败时，已导入的产物仍可使用。任务串行运行，关闭浏览器后继续执行。构建器重启后继续处理排队任务，中断的构建记录为失败。
3. 在镜像列表中启动测试。每个产物的测试实例使用 Docker 分配的独立端口和独立匿名卷。停止后可用同一个入口重启。移除测试容器会同时删除它的测试数据卷。
4. 删除镜像前检查容器引用及全部标签。镜像有多个标签时可以单独移除其中一个。若表中的共享或独占大小显示为 `—`，表示 Docker Engine 未提供这些数据。 [Docker 磁盘使用统计](https://docs.docker.com/reference/cli/docker/system/df/)

完整构建适配 `npm run build-docker` 生成 `dist/docker`、Dockerfile 将 `smanga-adonis` 克隆到 `/smanga-adonis` 的 Smanga 版本。选中版本的 Dockerfile 会在临时目录中引用两份已固定提交的源码，并通过 `buildx build --load` 将镜像导入本机。 [Buildx 镜像加载](https://docs.docker.com/reference/cli/docker/buildx/build/#load)

### 配置原生构建节点

同架构构建可直接使用部署主机的默认 Buildx。要在 x86-64 主机上使用独立的原生 ARM64 节点，可在 Builder 容器内创建一个命名 Docker context 和一个使用该 context 的单节点 builder。容器的 `builder-docker` 卷会保留这些配置。以下示例假设 ARM64 Docker Engine 已配置 TLS，并且三个客户端证书文件已放在 `secrets/` 下。

```sh
docker compose exec builder docker context create arm64-node --docker \
  "host=tcp://arm64.example.com:2376,ca=/run/builder-secrets/arm-ca.pem,cert=/run/builder-secrets/arm-cert.pem,key=/run/builder-secrets/arm-key.pem"
docker compose exec builder docker buildx create --name arm64-native --driver docker-container arm64-node
docker compose exec builder docker buildx inspect --bootstrap arm64-native
```

在 `.env` 设置 `BUILDER_ARM64_BUILDER=arm64-native`，再执行 `docker compose up -d` 载入配置。ARM64 部署主机可用 `BUILDER_AMD64_BUILDER` 配置远程 x86-64 节点。Builder 会读取 Docker context 对应主机的实际架构，优先安排原生构建。产物统一加载至 Builder 的宿主机镜像库。测试容器需要与宿主机平台兼容。 [Docker context](https://docs.docker.com/engine/manage-resources/contexts/) · [Docker 多平台构建](https://docs.docker.com/build/building/multi-platform/)

需要模拟时，先确认构建节点的 Buildx 已报告目标平台可用，再设置 `BUILDER_ALLOW_EMULATION=1` 并执行 `docker compose up -d`。网页会显示模拟模式，并要求为本次任务勾选确认。 [Docker 多平台构建](https://docs.docker.com/build/building/multi-platform/)

## 验证

```sh
node --test
```

在部署主机上分别验收 AMD64、ARM64 和双平台。核对两个提交 SHA、每份产物的平台和镜像 ID。双平台任务应产生两个独立标签。启动与宿主机兼容的测试容器，检查日志和访问地址，再停止并移除容器。

## Docker Hub 和阿里云 ACR

在 `secrets/registries.json` 配置需要使用的仓库，下面两个区块可独立配置。将文件权限设为 `0600`，更新配置后重启 Builder 进程。首次升级请使用 `docker compose up -d --build`，为镜像加入传输所需的 Skopeo。Windows 上直接执行 `npm start` 时可预览页面，执行镜像传输需要部署环境中的 Docker 和 Skopeo。

```json
{
  "hub": {
    "namespace": "your-user-or-organization",
    "image": "smanga-nodejs",
    "username": "docker-hub-user",
    "password": "docker-hub-access-token"
  },
  "acr": {
    "host": "your-instance-registry.cn-hangzhou.cr.aliyuncs.com",
    "region": "cn-hangzhou",
    "namespace": "your-namespace",
    "image": "smanga-nodejs",
    "username": "registry-user",
    "password": "registry-password",
    "instanceId": "cri-your-instance-id",
    "repoId": "crr-your-repository-id",
    "accessKeyId": "ram-access-key-id",
    "accessKeySecret": "ram-access-key-secret"
  }
}
```

- Docker Hub 的 `username` 和 `password` 填用户名和访问令牌。组织令牌可使用组织名，权限按仓库分配。公开仓库可省略凭证进行读取。删除操作调用 Docker Hub 的按标签接口，若服务拒绝则显示原因。 [Docker Hub 令牌](https://docs.docker.com/security/access-tokens/reference/) · [Docker Hub 标签管理](https://docs.docker.com/docker-hub/repos/manage/hub-images/tags/)
- ACR 的 `username` 和 `password` 是镜像仓库登录凭证。企业版额外配置 `instanceId`、`repoId` 和 RAM AccessKey 后可读取标签更新数据并调用 `DeleteRepoTag`。删除前使用 `GetRepository` 校验仓库 ID，用 `GetRepoTag` 核对 digest，因此 RAM 凭证也需要相应的读权限。使用 STS 凭证时同时填写 `securityToken`。未配置企业版管理凭证时，通过 Registry API 获取标签列表，按标签查看实际架构与 digest。 [ACR 标签列表](https://help.aliyun.com/zh/acr/developer-reference/api-cr-2018-12-01-listrepotag) · [ACR 仓库查询](https://help.aliyun.com/zh/acr/developer-reference/api-cr-2018-12-01-getrepository) · [ACR 标签详情](https://help.aliyun.com/zh/acr/developer-reference/api-cr-2018-12-01-getrepotag) · [ACR 删除标签](https://help.aliyun.com/zh/acr/developer-reference/api-cr-2018-12-01-deleterepotag)
- 在宿主机镜像列表点 **推送**，勾选目标并为每个仓库确认标签。每个仓库单独记录结果和 digest，可只重试失败的任务。推送直接读取本地镜像 ID。 [Skopeo 镜像传输](https://github.com/containers/skopeo/blob/main/docs/skopeo-copy.1.md)
- 在 **远程仓库** 分页查询标签，点 **查看 / 拉取** 后选择平台。镜像通过实际平台的 digest 拉取，完成后出现在宿主机列表。删除前会展示所选标签、digest 和当前页可识别的引用，并在提交时重新核对 digest。

### 合并多架构索引

1. 将 AMD64 和 ARM64 单平台镜像推送到同一个目标仓库，例如 `4.3.42-amd64` 和 `4.3.42-arm64`。向两家仓库发布时，每家都需要有两份产物。
2. 在 **远程仓库** 选择 Docker Hub 或 ACR，打开 **合并多架构索引**。输入两个来源标签或完整 `sha256:…`，以及目标版本标签或 `latest`。预检会读取实际平台、digest 和构建提交标签，并在可读取时检查仓库的标签策略。已有提交或版本标签不一致时会阻止合并。旧镜像缺少提交标签时，网页会在确认前提示手动核对。
3. 核对现有目标标签和将写入的两个 digest，确认后查看 **推送与拉取记录**。Builder 在写入前重新核对来源和目标，通过 Registry API 只提交 OCI 索引，并在写入后验证目标索引包含已确认的两个平台和 digest。索引复用该仓库内已存在的镜像层。 [OCI Distribution API](https://github.com/opencontainers/distribution-spec/blob/main/spec.md#pushing-manifests)

真实仓库验收请先用临时发布标签测试两家仓库的权限和不可变标签策略，再更新正式标签。仓库的标签更新接口不提供原子比较并写入，发布时应避免其他客户端同时改写同一个目标标签。

## Windows 发布与飞牛签名包

### 网页快速构建

在 Windows 安装 Node.js 22+、npm 和 Git，设置 `.env` 中的 `BUILDER_PASSWORD`，并在 `secrets/registries.json` 的 `acr` 项配置具有推送权限的仓库凭证。从 `smanga-builder` 目录运行 `npm start`，打开 `http://127.0.0.1:8787`，在 **构建方式** 选择 **快速构建**。分别选择前后端引用，并从 ACR 标签列表选择已验证的稳定基线，也可以直接输入基线标签或索引 digest。

点击 **构建并发布到 ACR** 后，可以在 **构建任务** 查看日志、两个架构的标签和发布索引的 digest。版本号取自前端 `package.json`。该流程直接通过 ACR API 发布镜像，无需启动 Docker Desktop 或安装 Skopeo。基线不兼容时任务会报告原因，选择兼容基线后即可重新提交。飞牛签名包仍可通过下方命令生成。

### 命令行发布与签名

在 Windows 安装 Node.js 22+、npm 和 Git，从 `smanga-builder` 目录运行发布命令。快速构建通过 ACR Registry API 读取稳定镜像并发布新的 OCI 索引，Windows 本机可以直接执行。也可以通过 Builder 网页启动完整构建。先配置 `secrets/registries.json` 的 `acr` 项，并在 `.env` 中设置以下签名路径。

```dotenv
BUILDER_FPK_TEMPLATE=../smanga-fnos
BUILDER_FPK_OUTPUT=data/releases
BUILDER_FNPACK=../fnpack.exe
BUILDER_FPK_KEY=secrets/developer.key
BUILDER_FPK_CERT=secrets/developer.crt
```

证书和匹配的私钥放在被 Git 忽略的 `secrets/`，并限制文件访问权限。Linux 上也可将 `BUILDER_FNPACK` 指向对应平台的可执行文件。源代码使用前后端仓库的完整 Git 引用，版本从前端 `package.json` 读取。先把该版本提交到 Builder 可读取的仓库，再执行：

```powershell
npm run release -- --frontend refs/heads/electron --backend refs/heads/main --baseline 4.3.43 --plan
npm run release -- --frontend refs/heads/electron --backend refs/heads/main --baseline 4.3.43
```

`--plan` 读取仓库与基线并显示计划采用的构建方式。输出中的 `fast` 表示快速构建，`buildx` 表示完整构建。正式发布时建议将前后端引用固定为计划输出的完整 SHA，也可以把基线固定为 OCI 索引 digest。基线必须来自已验证的稳定版本，并且 AMD64 和 ARM64 都在配置的同一个 ACR 仓库内。旧镜像需要带有两种平台一致的 Builder 前后端提交标签，供工具读取对应源码核对兼容性。基线缺少可验证的提交或独立应用层时，会走完整构建。

快速构建通过替换镜像应用层实现。Builder 在本机安装构建依赖并编译前后端，确认产物目录没有原生模块后，将产物打成两层，替换 AMD64 和 ARM64 基线镜像中的前端层和后端层。新镜像复用各自基线中的其他层，包括运行时和运行依赖。

依赖锁文件、Prisma schema 或迁移、Dockerfile、容器脚本或运行时模板变化时，命令使用同一组固定提交执行完整构建。也可用 `--full` 主动选择完整构建。完整构建需要配置好 Docker Engine 和两种架构的 Linux Buildx 节点，Windows 可通过 Docker Desktop 使用这些节点。使用模拟构建时，保留部署端设置 `BUILDER_ALLOW_EMULATION=1`，并在本次添加 `--allow-emulation`。

发布会先生成两个架构标签，再写入正式版本索引。正式版本标签已有镜像时会停止，避免覆盖。推送后会回读索引和镜像提交，确认两个架构一致，再用同一版本更新打包副本里的 `manifest` 与 Compose 镜像地址。签名包输出为 `data/releases/<包名>-<版本>.fpk`，原始模板可继续用于后续版本。如果镜像已经发布但签名步骤失败，可用相同的前后端提交加 `--fpk-only`，核对已发布版本后重新打包。签名包出炉后，仍需在 x86 和 ARM 真机验证首次初始化、扫描和升级。

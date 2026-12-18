const $ = selector => document.querySelector(selector)
const states = { queued: '排队', running: '进行中', succeeded: '成功', failed: '失败' }
const archName = arch => ({ amd64: 'x86-64 / amd64', arm64: 'ARM64 / arm64' })[arch] || arch || '未知'
const date = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
let images = []
let jobs = []
let selectedJob
let routes = {}
let submitting = false
let inventoryRequest
let registries = []
let registriesLoaded = false
let baselineTags = []
let baselineCursor
let remoteEntries = []
let remotePage = 0
let remoteNext = false
let remoteRequest = 0
let history = []

function node(tag, text, className) {
  const element = document.createElement(tag)
  if (text) element.textContent = text
  if (className) element.className = className
  return element
}

function button(label, action, className) {
  const element = node('button', label, className)
  element.type = 'button'
  element.addEventListener('click', async () => {
    element.disabled = true
    try {
      await action()
    } catch (error) {
      alertUser(error.message)
    } finally {
      element.disabled = false
    }
  })
  return element
}

function bytes(value) {
  if (value == null || value < 0) return '—'
  const index = Math.min(4, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)))
  return `${(value / 1024 ** index).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][index]}`
}

function alertUser(message) {
  $('#alert').textContent = message
  $('#alert').hidden = !message
}

function updateNavigation() {
  for (const link of document.querySelectorAll('#page-nav a')) {
    if (link.hash === location.hash) link.setAttribute('aria-current', 'location')
    else link.removeAttribute('aria-current')
  }
}

async function api(path, input) {
  const response = await fetch(`/api/${path}`, input === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Smanga-Builder': '1' }, body: JSON.stringify(input),
  })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '请求失败')
  return result
}

function metric(label, value) {
  const element = node('div')
  element.append(node('dt', label), node('dd', value))
  return element
}

const fastMode = () => $('#build-mode').value === 'fast'
const acrTarget = () => registries.find(registry => registry.id === 'acr' && registry.canPush)
const jobMode = job => job.mode === 'fast' ? '快速构建' : '完整构建'

function updateEnqueue() {
  const fast = fastMode()
  const baseline = $('#fast-baseline')
  $('#full-target').hidden = fast
  $('#build-platform').disabled = fast
  $('#fast-target').hidden = !fast
  baseline.disabled = !fast
  baseline.required = fast
  if (fast) {
    $('#allow-emulation-label').hidden = true
    $('#enqueue').textContent = '构建并发布到 ACR'
    $('#enqueue').disabled = submitting || !acrTarget() || !baseline.value.trim()
    return
  }
  $('#enqueue').textContent = '加入构建队列'
  const targets = $('#build-platform').value.split(',')
  const selected = targets.map(platform => routes[platform])
  const emulated = selected.some(route => route?.mode === 'emulated')
  $('#allow-emulation-label').hidden = !emulated
  if (!emulated) $('#allow-emulation').checked = false
  $('#execution').replaceChildren(...targets.map((platform, index) => {
    const route = selected[index]
    if (route?.mode === 'native' || route?.mode === 'emulated') {
      return node('span', `${platform} · ${route.mode === 'native' ? '原生' : '模拟'} · ${route.node}`, `status ${route.mode}`)
    }
    return node('span', `${platform} · ${route?.emulationAvailable ? '模拟未启用' : '当前不可用'}`, 'status unavailable')
  }))
  $('#enqueue').disabled = submitting || selected.some(route => !route || route.mode === 'unavailable')
    || (emulated && !$('#allow-emulation').checked)
}

async function refreshHost() {
  routes = {}
  updateEnqueue()
  try {
    const host = await api('host')
    $('#host').replaceChildren(metric('Docker 主机架构', archName(host.arch)), metric('CPU 核数', String(host.cpus)),
      metric('总内存', bytes(host.memory)), metric('Docker 数据目录', host.dockerRoot),
      ...host.builders.map(builder => metric(`Buildx · ${builder.builder}`,
        builder.error || `${builder.name} · ${archName(builder.arch)} · ${builder.platforms.join('、') || '未检测到平台'}`)))
    routes = host.routes
  } catch (error) {
    $('#host').replaceChildren(metric('Docker Engine', dockerStatus(error)))
  } finally {
    updateEnqueue()
  }
}

function dockerStatus(error) {
  return /ENOENT|ECONNREFUSED/.test(error.message) ? '未连接，可使用快速构建。' : `连接失败 · ${error.message}`
}

function updateFastAvailability() {
  const acr = acrTarget()
  $('#fast-availability').textContent = acr ? `AMD64 与 ARM64 将发布到 ${acr.repository}`
    : registriesLoaded ? '请在服务端配置阿里云 ACR 发布凭证。' : '正在读取仓库配置…'
  $('#load-baselines').hidden = !acr || (baselineTags.length > 0 && !baselineCursor)
  updateEnqueue()
}

async function loadBaselines() {
  const control = $('#load-baselines')
  control.disabled = true
  const status = $('#baseline-status')
  status.textContent = '正在读取 ACR 标签…'
  try {
    const query = baselineCursor ? `?${new URLSearchParams({ after: baselineCursor })}` : ''
    const { tags, next } = await api(`fast-baselines${query}`)
    baselineTags = [...new Set([...baselineTags, ...tags])].sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    baselineCursor = next
    $('#baseline-tags').replaceChildren(...baselineTags.map(tag => new Option('', tag)))
    control.textContent = next ? '加载更多标签' : '读取基线标签'
    status.textContent = baselineTags.length ? '' : '没有可选标签，可手动输入基线摘要。'
    updateFastAvailability()
  } catch (error) {
    status.textContent = `${error.message}。可直接输入基线标签或摘要。`
  } finally {
    control.disabled = false
  }
}

async function refreshRefs() {
  const control = $('#refresh-refs')
  control.disabled = true
  $('#ref-status').textContent = '正在读取两个仓库的分支与标签…'
  const results = await Promise.allSettled(['frontend', 'backend'].map(async key => {
    const refs = await api(`refs/${key}`)
    const options = refs.map(({ ref }) => {
      const entry = node('option')
      entry.value = ref
      entry.label = ref.replace(/^refs\/heads\//, '分支 · ').replace(/^refs\/tags\//, '标签 · ')
      return entry
    })
    $(`#${key}-refs`).replaceChildren(...options)
  }))
  const errors = results.flatMap((result, index) => result.status === 'rejected'
    ? [`${index ? '后端' : '前端'}：${result.reason.message}`] : [])
  $('#ref-status').textContent = errors.join('；') || '选择分支、标签，或输入完整提交 SHA。HEAD 使用默认分支。'
  control.disabled = false
}

function showJobs() {
  const list = $('#jobs')
  const focusedJob = list.contains(document.activeElement) ? document.activeElement.dataset.job : undefined
  list.replaceChildren(...jobs.map(job => {
    const row = node('div', '', 'job')
    const choice = button([jobMode(job), job.version, `${job.frontendRef} / ${job.backendRef}`, date(job.createdAt)]
      .filter(Boolean).join(' · '), () => viewJob(job.id))
    choice.dataset.job = job.id
    choice.setAttribute('aria-pressed', String(job.id === selectedJob))
    row.append(choice, node('span', states[job.status], `status ${job.status}`))
    return row
  }))
  if (!jobs.length) list.textContent = '暂无构建任务'
  if (focusedJob) list.querySelector(`[data-job="${focusedJob}"]`)?.focus({ preventScroll: true })
}

async function viewJob(id) {
  selectedJob = id
  $('#build-log').hidden = false
  if ($('#log').dataset.job !== id) $('#log').textContent = '读取中…'
  showJobs()
  await refreshLog()
}

async function refreshLog() {
  const id = selectedJob
  if (!id) return
  const job = jobs.find(item => item.id === id)
  if (!job) return
  const { text, tail } = await api(`jobs/${id}/logs`)
  if (selectedJob !== id) return
  $('#job-details').replaceChildren(...[
    [jobMode(job), states[job.status], job.platform, job.tag, job.digest].filter(Boolean).join(' · '),
    job.baseline && ['基线', job.baseline, job.baselineDigest].filter(Boolean).join(' · '),
    job.frontendSha && `前端 ${job.frontendSha}`, job.backendSha && `后端 ${job.backendSha}`,
    ...(job.outputs || []).map(output => {
      const route = job.plan?.[output.platform]
      const state = output.status === 'queued' && job.status === 'failed' ? '未执行' : states[output.status]
      return [output.platform, state, route && `${route.mode === 'native' ? '原生' : '模拟'} ${route.node}`,
        output.tag, output.imageId || output.digest, output.error].filter(Boolean).join(' · ')
    }),
    !job.outputs && job.imageId && `镜像 ${job.imageId}`, job.error && `失败原因：${job.error}`,
    tail && '显示日志末尾',
  ].filter(Boolean).map(line => node('span', line)))
  const log = $('#log')
  const follow = log.dataset.job !== id || log.scrollHeight - log.scrollTop - log.clientHeight < 28
  const output = text || '等待构建输出…'
  if (log.textContent !== output) log.textContent = output
  log.dataset.job = id
  if (follow) log.scrollTop = log.scrollHeight
}

function refreshInventory() {
  inventoryRequest ??= loadInventory().finally(() => { inventoryRequest = undefined })
  return inventoryRequest
}

function showInventoryError(error) {
  const message = dockerStatus(error)
  $('#builder-images').textContent = `宿主机镜像无法读取。${message}`
  $('#test-list').textContent = '测试容器需要连接 Docker Engine。'
}

async function loadInventory() {
  const info = await api('inventory')
  images = info.images
  $('#builder-images').textContent = info.builderImages.length ? `构建器镜像 · ${info.builderImages.join('、')}` : ''
  const disk = info.disk ? `${bytes(info.disk.total)} 总量 / ${bytes(info.disk.used)} 已用 / ${bytes(info.disk.available)} 可用` : '文件系统数据不可用'
  const usage = $('#disk-usage') || node('dl', '', 'metrics')
  usage.id = 'disk-usage'
  usage.replaceChildren(metric('Docker 数据盘', disk), metric('镜像层', bytes(info.allImageBytes)), metric('构建缓存', bytes(info.cacheBytes)))
  $('#builder-images').after(usage)
  showImages()
  showTests(info.tests)
}

function showImages() {
  const search = $('#search').value.trim().toLowerCase()
  const rows = images.filter(image => [image.version, image.arch, image.id, ...image.tags]
    .some(value => value?.toLowerCase().includes(search))).map(image => {
    const row = node('tr')
    const version = node('td', image.version || '—')
    version.append(node('div', `${image.os}/${image.arch}`, 'muted'))
    const labels = node('td')
    for (const tag of image.tags) labels.append(node('code', tag))
    const id = node('code', image.id, 'muted')
    labels.append(id)
    const refs = node('td', image.references.length ? '' : '无')
    for (const ref of image.references) refs.append(node('div', `${ref.name || ref.id} · ${ref.state}`))
    const controls = node('td')
    const actions = node('div', '', 'actions')
    const start = button('启动测试', () => mutate(`images/${image.id}/test`, {}))
    actions.append(start)
    if (registries.some(registry => registry.canPush)) actions.append(button('推送', () => confirmPush(image)))
    if (image.tags.length > 1) actions.append(button('删除标签', () => confirmRemove(image, 'tag'), 'danger'))
    actions.append(button('删除镜像', () => confirmRemove(image, 'image'), 'danger'))
    controls.append(actions)
    row.append(version, labels, node('td', date(image.created)),
      node('td', [image.size, image.shared, image.unique].map(bytes).join(' / ')), refs, controls)
    return row
  })
  if (!rows.length) {
    const row = node('tr')
    const cell = node('td', images.length ? '未找到匹配的产物' : '暂无 Smanga 构建产物', 'muted')
    cell.colSpan = 6
    row.append(cell)
    rows.push(row)
  }
  $('#image-list').replaceChildren(...rows)
}

function showTests(tests) {
  $('#test-list').replaceChildren(...tests.map(test => {
    const row = node('div', '', 'test')
    row.append(node('span', `${test.name} · ${test.status}`, 'test-name'))
    if (test.port) {
      const local = test.bind === '127.0.0.1'
      const hostname = local ? test.bind : test.bind === '0.0.0.0' ? location.hostname : test.bind
      const address = `http://${hostname}:${test.port}/`
      const link = node('a', address)
      link.href = address
      link.target = '_blank'
      link.rel = 'noopener noreferrer'
      row.append(link)
      if (local) row.append(node('span', 'Docker 主机本地', 'muted'))
    }
    const actions = node('div', '', 'actions')
    actions.append(button('启动日志', () => testLogs(test)))
    if (test.state === 'running') actions.append(button('停止', () => mutate(`tests/${test.id}/stop`, {})))
    else actions.append(button('移除容器', async () => {
      if (await dialog('移除测试容器', node('p', `${test.name}\n此操作会删除该实例的测试数据卷。`))) {
        await mutate(`tests/${test.id}/remove`, {})
      }
    }, 'danger'))
    row.append(actions)
    return row
  }))
  if (!tests.length) $('#test-list').textContent = '暂无测试容器'
}

function dialog(title, content, confirm = true, enabled = true) {
  const popup = $('#dialog')
  $('#dialog-title').textContent = title
  $('#dialog-content').replaceChildren(content)
  $('#dialog-accept').hidden = !confirm
  $('#dialog-accept').disabled = !enabled
  popup.returnValue = 'cancel'
  popup.showModal()
  return new Promise(resolve => popup.addEventListener('close', () => resolve(popup.returnValue === 'accept'), { once: true }))
}

async function testLogs(test) {
  const output = node('pre', '读取中…')
  const content = node('div')
  const refresh = async () => {
    const { text } = await api(`tests/${test.id}/logs`)
    output.textContent = text || '暂无容器日志'
    output.scrollTop = output.scrollHeight
  }
  content.append(output, button('刷新日志', refresh))
  await refresh()
  await dialog(`启动日志 · ${test.name}`, content, false)
}

async function confirmRemove(image, mode) {
  const content = node('div')
  const allowed = !image.references.length
  content.append(node('p', `镜像 ${image.id}\n${allowed ? '容器引用：无' : `请先处理容器引用：${image.references.map(ref => `${ref.name || ref.id} (${ref.state})`).join('、')}`}`))
  const picker = node('select')
  if (mode === 'tag') {
    for (const tag of image.tags) picker.append(new Option(tag, tag))
    const label = node('label', '将删除的标签 ')
    label.append(picker)
    content.append(label)
  } else content.append(node('p', `将删除的标签\n${image.tags.join('\n') || '无标签'}`))
  if (await dialog(mode === 'tag' ? '删除标签' : '删除镜像', content, allowed)) {
    await mutate(`images/${image.id}/delete`, { mode, tag: picker.value, tags: image.tags })
  }
}

async function mutate(path, payload) {
  alertUser('')
  let failure
  try { await api(path, payload) } catch (error) { failure = error }
  try { await refreshInventory() } catch (error) { failure ??= error }
  if (failure) throw failure
}

async function confirmPush(image) {
  const content = node('div')
  content.append(node('p', `${image.os}/${image.arch} · ${image.id}`))
  const choices = registries.filter(registry => registry.canPush).map(registry => {
    const item = node('div', '', 'target-choice')
    const choose = node('input')
    choose.type = 'checkbox'
    const label = node('label', `${registry.name} · ${registry.repository}`)
    label.prepend(choose)
    const name = node('label', '目标标签')
    const tag = node('input')
    tag.type = 'text'
    tag.value = `${image.version || 'test'}-${image.arch}`
    tag.pattern = '[A-Za-z0-9_][A-Za-z0-9_.\\-]{0,127}'
    tag.maxLength = 128
    tag.required = true
    tag.disabled = true
    name.append(tag)
    item.append(label, name)
    content.append(item)
    choose.addEventListener('change', () => {
      tag.disabled = !choose.checked
      $('#dialog-accept').disabled = !choices.some(choice => choice.choose.checked)
    })
    return { registry: registry.id, choose, tag }
  })
  const confirmed = await dialog('确认推送镜像', content, true, false)
  if (!confirmed) return
  await api(`images/${image.id}/push`, { targets: choices.filter(choice => choice.choose.checked)
    .map(choice => ({ registry: choice.registry, tag: choice.tag.value.trim() })) })
  await refreshTransfers()
}

async function loadRegistries() {
  try {
    registries = await api('registries')
  } finally {
    registriesLoaded = true
    updateFastAvailability()
  }
  if (fastMode() && acrTarget()) loadBaselines()
  showImages()
  if (!registries.length) {
    $('#registry-notice').textContent = '尚未配置远程仓库。部署时可在 secrets/registries.json 添加 Docker Hub 或阿里云 ACR。'
    return
  }
  $('#registry-target').replaceChildren(...registries.map(registry => new Option(`${registry.name} · ${registry.repository}`, registry.id)))
  $('#registry-controls').hidden = false
  $('#refresh-remote').hidden = false
  await loadRemote(true)
}

async function loadRemote(reset) {
  const id = $('#registry-target').value
  const request = ++remoteRequest
  if (reset) {
    remoteEntries = []
    remotePage = 0
    remoteNext = false
    showRemote()
  }
  $('#registry-notice').textContent = '读取远程标签…'
  $('#next-remote').disabled = true
  try {
    const page = remotePage + 1
    const result = await api(`registries/${id}/tags?page=${page}`)
    if (request !== remoteRequest) return
    const entries = new Map(remoteEntries.map(entry => [entry.tag, entry]))
    for (const entry of result.entries) entries.set(entry.tag, { ...entry, page })
    remoteEntries = [...entries.values()]
    remotePage = page
    remoteNext = result.next
    showRemote()
  } catch (error) {
    if (request === remoteRequest) $('#registry-notice').textContent = error.message
  } finally {
    if (request === remoteRequest) $('#next-remote').disabled = false
  }
}

function showRemote() {
  const needle = $('#registry-search').value.trim().toLowerCase()
  const target = registries.find(item => item.id === $('#registry-target').value)
  const filtered = remoteEntries.filter(entry => entry.tag.toLowerCase().includes(needle))
  $('#registry-notice').textContent = `已加载 ${remoteEntries.length} 个标签${needle ? `，匹配 ${filtered.length} 个` : ''}`
  $('#remote-table').hidden = !filtered.length
  $('#next-remote').hidden = !remoteNext
  $('#merge-index').hidden = !target?.canPush
  $('#remote-tags').replaceChildren(...filtered.map(entry => {
    const row = node('tr')
    const digest = node('td')
    digest.append(node('code', entry.digest || '查看详情'))
    const actions = node('td')
    actions.append(button('查看 / 拉取', () => showRemoteTag(target, entry, 'pull')))
    if (target.canDelete) actions.append(button('删除标签', () => showRemoteTag(target, entry, 'delete'), 'danger'))
    row.append(node('td', entry.tag), digest, node('td', entry.platforms.join('、') || '查看详情'), node('td', date(entry.updated)), actions)
    return row
  }))
}

async function mergeIndex() {
  const registry = registries.find(item => item.id === $('#registry-target').value)
  const content = node('div', '', 'index-fields')
  content.append(node('p', `${registry.name} · ${registry.repository}`))
  const tags = node('datalist')
  tags.id = 'merge-tags'
  tags.replaceChildren(...remoteEntries.map(entry => new Option('', entry.tag)))
  content.append(tags)
  const inputs = {}
  for (const [key, label, example] of [
    ['tag', '目标版本标签', '4.3.42 或 latest'],
    ['amd64', 'AMD64 来源标签或 digest', '4.3.42-amd64'],
    ['arm64', 'ARM64 来源标签或 digest', '4.3.42-arm64'],
  ]) {
    const element = node('label', label)
    const input = node('input')
    input.required = true
    input.placeholder = example
    input.autocomplete = 'off'
    input.maxLength = 128
    input.setAttribute('list', tags.id)
    element.append(input)
    content.append(element)
    inputs[key] = input
  }
  inputs.tag.addEventListener('change', () => {
    const version = inputs.tag.value.trim()
    if (!version || version === 'latest') return
    if (!inputs.amd64.value) inputs.amd64.value = `${version}-amd64`
    if (!inputs.arm64.value) inputs.arm64.value = `${version}-arm64`
  })
  if (!await dialog('预检多架构索引', content)) return
  const request = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value.trim()]))
  const path = `registries/${registry.id}/index`
  const preview = await api(`${path}/preview`, request)
  const confirm = node('div')
  confirm.append(node('p', `${registry.name} · ${registry.repository}:${preview.tag}\n${preview.previous
    ? `现有标签 ${preview.previous.digest} · ${preview.previous.kind === 'index' ? '镜像索引' : '单平台镜像'}` : '当前没有目标标签'}`))
  for (const source of preview.sources) {
    confirm.append(node('p', `${source.platform} · ${source.reference}\n${source.digest}\n前端 ${source.frontend || '未标注'}\n后端 ${source.backend || '未标注'}`, 'remote-message'))
  }
  if (!preview.commitsVerified) confirm.append(node('p', '来源镜像的提交标签不完整。请核对两份镜像来自同一版本再确认。', 'status emulated remote-message'))
  if (preview.writePolicy === 'matches') confirm.append(node('p', '目标索引已指向这两个 digest。', 'muted remote-message'))
  if (preview.writePolicy === 'unchecked') confirm.append(node('p', '仓库将在提交时校验写入权限与标签可变性。', 'muted remote-message'))
  if (!await dialog('确认写入多架构索引', confirm)) return
  await api(`${path}/publish`, { ...request, confirmation: preview.confirmation })
  await refreshTransfers()
}

async function showRemoteTag(registry, entry, action) {
  const base = `registries/${registry.id}/tags/${encodeURIComponent(entry.tag)}`
  const details = await api(`${base}?page=${entry.page}`)
  const content = node('div')
  content.append(node('p', `${registry.name} · ${registry.repository}:${entry.tag}\n${details.digest}\n${details.kind === 'index' ? '镜像索引' : '单平台镜像'}`))
  const platforms = node('p', details.platforms.map(item => `${item.platform} · ${item.digest}`).join('\n'))
  content.append(platforms)
  const selected = node('select')
  if (action === 'delete') {
    const refs = details.references.map(ref => `${ref.tag}（${ref.type === 'index' ? '索引引用' : '相同 digest'}）`)
    content.append(node('p', `${entry.tag === 'latest' ? '所选标签是 latest。\n' : ''}第 ${entry.page} 页可识别引用：${refs.join('、') || '无'}。`))
  } else {
    const label = node('label', '选择拉取平台 ')
    const unique = [...new Set(details.platforms.map(item => item.platform))]
    selected.replaceChildren(...unique.map(platform => new Option(platform, platform)))
    label.append(selected)
    content.append(label)
  }
  const canConfirm = action === 'delete' || details.platforms.length > 0
  if (!await dialog(action === 'delete' ? '确认删除远程标签' : '拉取到宿主机', content, canConfirm)) return
  await api(`${base}/${action}`, { digest: details.digest, platform: selected.value })
  if (action === 'delete' && $('#registry-target').value === registry.id) await loadRemote(true)
  if (action === 'pull') await refreshTransfers()
}

async function refreshTransfers() {
  const latest = await api('transfers')
  const pulled = latest.some(job => job.action === 'pull' && job.status === 'succeeded'
    && !history.some(previous => previous.id === job.id && previous.status === 'succeeded'))
  if (JSON.stringify(latest) === JSON.stringify(history) && $('#transfer-list').dataset.loaded) return
  const published = latest.some(job => job.action === 'index' && job.registry === $('#registry-target').value
    && job.status === 'succeeded' && history.some(previous => previous.id === job.id && previous.status !== 'succeeded'))
  history = latest
  $('#transfer-list').dataset.loaded = '1'
  $('#transfer-list').replaceChildren(...history.map(job => {
    const row = node('div', '', 'job')
    const detail = node('div', '', 'transfer-name')
    const action = { push: '推送', pull: '拉取', index: '合并索引' }[job.action]
    detail.append(node('div', `${action} · ${job.name} · ${job.ref}`),
      node('div', [job.platform, job.digest, date(job.createdAt)].filter(Boolean).join(' · '), 'muted'))
    if (job.error) detail.append(node('div', job.error, 'failed'))
    row.append(detail, node('span', states[job.status], `status ${job.status}`))
    if (job.status === 'failed' && job.action !== 'index') row.append(button('重试', async () => {
      await api(`transfers/${job.id}/retry`, {})
      await refreshTransfers()
    }))
    return row
  }))
  if (!history.length) $('#transfer-list').textContent = '暂无镜像传输任务'
  if (pulled) {
    if (inventoryRequest) await inventoryRequest.catch(() => {})
    await refreshInventory()
  }
  if (published) await loadRemote(true)
}

$('#build-form').addEventListener('submit', async event => {
  event.preventDefault()
  submitting = true
  updateEnqueue()
  alertUser('')
  try {
    const data = Object.fromEntries([...new FormData(event.currentTarget)].map(([key, value]) => [key, value.trim()]))
    const job = await api('jobs', data.mode === 'fast' ? data
      : { ...data, plan: routes, allowEmulation: $('#allow-emulation').checked })
    jobs = [job, ...jobs.filter(item => item.id !== job.id)]
    await viewJob(job.id)
  } catch (error) {
    alertUser(error.message)
  } finally {
    submitting = false
    updateEnqueue()
  }
})
$('#close-log').addEventListener('click', () => {
  selectedJob = undefined
  $('#build-log').hidden = true
  showJobs()
})
$('#search').addEventListener('input', showImages)
$('#refresh-refs').addEventListener('click', refreshRefs)
$('#build-mode').addEventListener('change', () => {
  updateFastAvailability()
  if (fastMode() && acrTarget() && !baselineTags.length && !$('#load-baselines').disabled) loadBaselines()
})
$('#fast-baseline').addEventListener('input', updateEnqueue)
$('#load-baselines').addEventListener('click', loadBaselines)
$('#refresh-remote').addEventListener('click', () => loadRemote(true))
$('#next-remote').addEventListener('click', () => loadRemote(false))
$('#registry-target').addEventListener('change', () => loadRemote(true))
$('#registry-search').addEventListener('input', showRemote)
$('#merge-index').addEventListener('click', event => {
  const control = event.currentTarget
  control.disabled = true
  mergeIndex().catch(error => { $('#registry-notice').textContent = error.message })
    .finally(() => { control.disabled = false })
})
$('#build-platform').addEventListener('change', () => {
  $('#allow-emulation').checked = false
  updateEnqueue()
})
$('#allow-emulation').addEventListener('change', updateEnqueue)
$('#refresh').addEventListener('click', async () => {
  alertUser('')
  await Promise.all([refreshHost(), refreshInventory().catch(showInventoryError)])
})

async function pollJobs() {
  try {
    const latest = await api('jobs')
    const becameReady = latest.some(job => {
      if (job.mode === 'fast') return false
      const previous = jobs.find(item => item.id === job.id)
      return previous && ((job.status === 'succeeded' && previous.status !== 'succeeded')
        || job.outputs?.some(output => output.imageId && !previous.outputs?.some(item => item.imageId === output.imageId)))
    })
    if (JSON.stringify(latest) !== JSON.stringify(jobs)) {
      jobs = latest
      showJobs()
    }
    if (becameReady) refreshInventory().catch(showInventoryError)
    await refreshLog()
  } catch (error) {
    alertUser(error.message)
  } finally {
    setTimeout(pollJobs, 1500)
  }
}

window.addEventListener('hashchange', updateNavigation)
updateNavigation()
showJobs()
refreshHost()
refreshInventory().catch(showInventoryError)
refreshRefs()
pollJobs()
loadRegistries().catch(error => { $('#registry-notice').textContent = error.message })
async function pollTransfers() {
  try { await refreshTransfers() } catch (error) { alertUser(error.message) }
  finally { setTimeout(pollTransfers, 2000) }
}
pollTransfers()

import type { ExtensionContext } from '@earendil-works/pi-coding-agent'
import { matchesKey, SelectList } from '@earendil-works/pi-tui'
import { sanitizeSingleLine, sanitizeText, truncateWidth, wrapDisplayText } from './ui-text.ts'

type Metadata = {
  description?: string
  sourceInfo?: { source?: string; path?: string; baseDir?: string; scope?: string }
}
type Choice = { n: string; base: boolean; on: boolean }
export function permissionRow(choice: Choice, info: Metadata | undefined, available: boolean, summary?: string) {
  const { n, on } = choice
  const star = n === '*'
  const name = star ? '默认允许未单独设置的技能' : sanitizeSingleLine(n)
  const source = sanitizeSingleLine(info?.sourceInfo?.source)
  const path = sanitizeSingleLine(info?.sourceInfo?.path)
  const short = (value: string) => value.replaceAll('\\', '/').replace(/\/+$/, '').split('/').at(-1)
  const local = path.replaceAll('\\', '/').replace(/\/(?:src\/)?(?:index\.[cm]?[jt]s|SKILL\.md)$/i, '')
  const scope =
    info?.sourceInfo?.scope === 'project' ? '项目' : info?.sourceInfo?.scope === 'user' ? '用户' : '本地'
  const origin = star
    ? '默认规则'
    : source === 'builtin'
      ? 'Pi 内置'
      : source.startsWith('npm:')
        ? source.slice(4)
        : (!source || source === 'local' || source === 'extension') && local
          ? scope + ' · ' + short(local)
          : short(source) || short(sanitizeSingleLine(info?.sourceInfo?.baseDir)) || '来源未知'
  const description = star
    ? '单项设置优先。此规则也适用于以后新增的技能。'
    : sanitizeText(info?.description).trim() || '未提供说明'
  const label = (on ? '✓ ' : '· ') + name + (available ? '' : '（当前不可用）')
  const intro = sanitizeSingleLine(summary)
  const preview = origin + '  ' + sanitizeSingleLine(truncateWidth(intro || sanitizeSingleLine(description), 100))
  const detail = [
    intro,
    description,
    source && source !== 'builtin' && source !== origin ? '来源  ' + source : '',
    path && !path.startsWith('builtin:') ? '入口  ' + path : '',
  ]
    .filter(Boolean)
    .join('\n')
  return { ...choice, label, preview, origin, detail }
}
type Row = ReturnType<typeof permissionRow>

export async function pickPermission(c: ExtensionContext, title: string, rows: Row[], focus?: string) {
  // Sort just the menu, leaving Pi's tool order, skill catalog and saved rules intact.
  const sorted = [...rows].sort(
    (a, b) =>
      Number(a.n === '*') - Number(b.n === '*') ||
      Number(b.on) - Number(a.on) ||
      a.n.localeCompare(b.n, 'en'),
  )
  if (c.mode === 'tui' && typeof c.ui.custom === 'function') {
    return c.ui.custom<Row | undefined>(
      (tui, theme, _keys, done) => {
        const maxHeight = () => Math.max(6, Math.min(32, Math.floor(tui.terminal.rows * 0.9)))
        const items = sorted.map((r) => ({ value: r.n, label: r.label, description: r.preview }))
        items.push({ value: '', label: '返回', description: '返回上级菜单后选择保存或取消' })
        let height = maxHeight()
        let page = 0
        const makeList = (value?: string) => {
          const list = new SelectList(
            items,
            Math.max(1, Math.floor(height / 2) - 1),
            {
              selectedPrefix: (s) => theme.fg('accent', s),
              selectedText: (s) => theme.fg('accent', s),
              description: (s) => theme.fg('muted', s),
              scrollInfo: (s) => theme.fg('dim', s),
              noMatch: (s) => s,
            },
            { minPrimaryColumnWidth: 16, maxPrimaryColumnWidth: 34 },
          )
          list.setSelectedIndex(
            Math.max(
              0,
              items.findIndex((item) => item.value === value),
            ),
          )
          list.onSelectionChange = () => {
            page = 0
          }
          list.onCancel = () => done(undefined)
          list.onSelect = (item) => done(sorted.find((r) => r.n === item.value))
          return list
        }
        let list = makeList(focus)
        const selected = () => sorted.find((r) => r.n === list.getSelectedItem()?.value)
        return {
          invalidate() {
            list.invalidate()
          },
          handleInput(data: string) {
            if (matchesKey(data, 'right')) page++
            else if (matchesKey(data, 'left')) page = Math.max(0, page - 1)
            else if (matchesKey(data, 'space')) return done(selected())
            else list.handleInput(data)
            tui.requestRender()
          },
          handleMouse(event) {
            if (event.type !== 'wheel' && event.y < 1) return
            return list.handleMouse({ ...event, y: event.y - 1 })
          },
          render(width: number) {
            if (height !== maxHeight()) {
              height = maxHeight()
              list = makeList(list.getSelectedItem()?.value)
              page = 0
            }
            const lines = list.render(width)
            const row = selected()
            const header = row ? row.label + ' · ' + row.origin : '返回'
            const heading = truncateWidth(header, width)
            const detail = row?.detail ?? '返回上级菜单后选择保存或取消'
            const body = wrapDisplayText(heading === header ? detail : header + '\n' + detail, width)
            const size = Math.max(1, height - lines.length - 3)
            const pages = Math.ceil(body.length / size)
            page = Math.min(page, pages - 1)
            const hint =
              (pages > 1 ? '←→ 说明 ' + (page + 1) + '/' + pages + '  ' : '') +
              '↑↓ 选择  Enter 切换  Esc 返回'
            return [
              theme.bold(truncateWidth(title, width)),
              ...lines,
              theme.fg('accent', heading),
              ...body.slice(page * size, (page + 1) * size).map((line) => truncateWidth(line, width)),
              theme.fg('dim', truncateWidth(hint, width)),
            ]
          },
        }
      },
      { overlay: true, overlayOptions: { width: '94%', maxHeight: '94%', anchor: 'center' } },
    )
  }
  const options = sorted.map((r) => r.label + '  ·  ' + r.origin + '  ' + sanitizeSingleLine(r.detail))
  const picked = await c.ui.select(title, ['返回', ...options])
  return picked ? sorted[options.indexOf(picked)] : undefined
}

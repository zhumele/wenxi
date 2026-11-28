/**
 * 「关于 / About」卡片（只读）。
 *
 * 目的：把 AGPL-3.0 §13 要求的「远程用户可获取对应源码」做进网络界面本身，
 * 而不是只放在安装包目录里。因此这里给出：许可全文链接（由 wenxi-server
 * 的 //go:embed 从同一个端口提供）、本包修改版源码与上游源码地址，以及
 * 「第三方构建」的显著声明。
 *
 * 约束：本模块不调用任何写接口、不监听轮询、不修改 AppState，纯展示。
 * 站内许可链接一律写成相对路径（不以 / 开头），兼容飞牛桌面 iframe 可能
 * 带路径前缀的情况；hash 路由（#/settings）不参与相对 URL 解析。
 */

import { el } from '../lib/dom'

/** __APP_VERSION__ 由 vite.config.ts 的 define 从 package.json 注入。 */
declare const __APP_VERSION__: string

/** 外链统一带这些属性：新标签打开 + 反代/iframe 下的安全与隐私隔离。 */
function externalLink(href: string, label: string): HTMLAnchorElement {
  return el('a', {
    class: 'about__link',
    href,
    target: '_blank',
    rel: 'noopener noreferrer',
  }, [label])
}

/**
 * 站内许可文件链接。href 保持源码里写的相对路径（不以 / 开头）：
 * 浏览器会按文档所在目录解析，飞牛桌面 iframe 若带路径前缀也能正确命中；
 * hash 路由（#/settings）不参与相对 URL 解析，无需额外处理。
 */
function licenseLink(rel: string, label: string): HTMLAnchorElement {
  return el('a', { class: 'about__link', href: rel }, [label])
}

export function createAboutCard(): HTMLElement {
  const version = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : '未知'

  // 第三方构建提示：显著、放在最上面，避免被误认为官方发行版。
  const thirdPartyNote = el('div', { class: 'notice notice--warn about__disclaimer' }, [
    el('strong', {}, ['本应用为第三方构建，非文析助手官方发行版。']),
    ' 由第三方为适配飞牛 fnOS 而打包，未经上游项目背书；应用名称与图标仅用于标识来源。',
  ])

  return el('section', { class: 'card about', id: 'about', 'aria-label': '关于' }, [
    el('h2', { class: 'card__title' }, ['关于 / About']),
    el('p', { class: 'card__desc' }, [
      '本程序的许可、对应源码获取方式与第三方组件声明。此区块仅供查阅，不会修改任何配置。',
    ]),
    thirdPartyNote,

    el('dl', { class: 'about__grid' }, [
      el('dt', {}, ['应用']),
      el('dd', {}, [
        '文析助手（AsterLink） · 版本 ',
        el('span', { class: 'about__version', id: 'about-version' }, [version]),
        el('span', { class: 'about__hint' }, ['（版本号取自 package.json，构建期注入）']),
      ]),

      el('dt', {}, ['许可']),
      el('dd', {}, [
        el('strong', {}, ['GNU AGPL-3.0']),
        ' —— 本程序为自由软件，依据 AGPL-3.0 分发，不提供任何担保。',
        el('br', {}),
        '下载内核 Gopeed 为 GPL-3.0，第三方组件清单见下方声明。',
      ]),

      el('dt', {}, ['获取源码']),
      el('dd', {}, [
        el('div', { class: 'about__row' }, [
          el('span', { class: 'about__tag' }, ['本包修改版']),
          externalLink('https://github.com/zhumele/wenxi', 'https://github.com/zhumele/wenxi'),
        ]),
        el('div', { class: 'about__hint' }, [
          '本 fnOS 包对应的源码（含上游未提供的 fnOS 适配、Web 前端与 Go 服务入口），AGPL §13 要求向远程用户提供。',
        ]),
        el('div', { class: 'about__row' }, [
          el('span', { class: 'about__tag' }, ['上游原项目']),
          externalLink('https://github.com/z7786/wenxi', 'https://github.com/z7786/wenxi'),
        ]),
        el('div', { class: 'about__hint' }, [
          '本包基于该上游项目派生；上游不含本包的 fnOS 适配内容。链接文字可直接选中复制。',
        ]),
      ]),

      el('dt', {}, ['许可全文']),
      el('dd', {}, [
        licenseLink('./licenses/LICENSE.txt', 'AGPL-3.0 许可全文（LICENSE.txt）'),
        el('br', {}),
        licenseLink('./licenses/THIRD_PARTY_NOTICES.md', '第三方组件声明（THIRD_PARTY_NOTICES.md）'),
        el('br', {}),
        licenseLink('./licenses/Gopeed-LICENSE.txt', 'Gopeed 内核 GPL-3.0 全文'),
        el('div', { class: 'about__hint' }, [
          '以上文件随服务内嵌资源一同提供，链接使用相对路径，在飞牛桌面 iframe 的路径前缀下同样可用。',
        ]),
      ]),
    ]),
  ])
}

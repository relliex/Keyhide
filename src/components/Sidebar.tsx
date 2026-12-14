import { NavLink } from 'react-router-dom'
import { LayoutDashboard, Server, Network, ScrollText, Settings, Boxes, Search, LockKeyhole, ChevronRight } from 'lucide-react'
import brandIcon from '../../resources/icon.png'
import { useAppStore } from '../stores/app'
import { APP_VERSION } from '../../electron/shared/version'
import { clientBaseUrl } from '../lib/utils'

export const navItems = [
  { path: '/dashboard', label: '工作台', description: '服务概况与快速接入', icon: LayoutDashboard, group: '工作空间' },
  { path: '/platforms', label: '上游平台', description: '管理平台、密钥与连接', icon: Network, group: '资源管理' },
  { path: '/models', label: '模型目录', description: '查找模型、配置名称与容量', icon: Boxes, group: '资源管理' },
  { path: '/proxy', label: '代理服务', description: '应用接入、服务配置与示例', icon: Server, group: '工作空间' },
  { path: '/logs', label: '请求日志', description: '查看请求结果与排查问题', icon: ScrollText, group: '工作空间' },
  { path: '/settings', label: '设置与路由', description: '路由规则、偏好与数据管理', icon: Settings, group: '系统' }
]
const groups = ['工作空间', '资源管理', '系统']

export function Sidebar({ onSearch }: { onSearch: () => void }) {
  const proxyRunning = useAppStore((state) => state.proxyRunning)
  const data = useAppStore((state) => state.data)
  return <aside className="sidebar" aria-label="主导航">
    <div className="brand"><div className="brand-mark"><img src={brandIcon} alt="" aria-hidden="true" width={36} height={36} /></div><div className="brand-text"><p className="brand-name">Keyhide<span>本地版</span></p><p className="brand-caption">密钥安全，连接自由</p></div></div>
    <button onClick={onSearch} title="快速导航 (Ctrl+K)" aria-label="快速导航 (Ctrl+K)" className="sidebar-search"><Search size={16} /><span className="sidebar-command-label">搜索与快速导航</span><kbd className="sidebar-command-label">Ctrl K</kbd></button>
    <nav className="sidebar-navigation">{groups.map(group => <div className="nav-group" key={group}><p className="nav-group-label">{group}</p>{navItems.filter(item => item.group === group).map(({ path, label, icon: Icon }) => <NavLink key={path} to={path} title={label} aria-label={label} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}><Icon size={18} strokeWidth={1.7} aria-hidden="true" /><span className="nav-label">{label}</span>{path === '/platforms' && !!data?.platforms.length && <span className="nav-count">{data.platforms.length}</span>}</NavLink>)}</div>)}</nav>
    <NavLink to="/proxy" className="sidebar-service" aria-label="查看本地服务"><span className={`status-dot ${proxyRunning ? 'active' : ''}`} /><span className="sidebar-footer"><strong>{proxyRunning ? '本地服务运行中' : '本地服务已停止'}</strong><small>{proxyRunning && data ? clientBaseUrl(data.proxy) : '接入应用前请启动服务'}</small></span><ChevronRight size={15} className="sidebar-footer" /></NavLink>
    <div className="sidebar-bottom sidebar-footer"><span><LockKeyhole size={12} />加密存储于本机</span><span>v{APP_VERSION}</span></div>
  </aside>
}

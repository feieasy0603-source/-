import { ArrowRight, CheckCircle2, Cloud, Gauge, Globe2, Layers3, LockKeyhole, ServerCog, ShieldCheck, Sparkles, UserPlus, Zap } from 'lucide-react'
import { useSiteSettings } from '../site-branding'

const features = [
  { icon: <Globe2 size={21} />, title: '精选域名资源', detail: '登录后查看平台当前开放的主域名、备案状态和可接入范围。' },
  { icon: <Layers3 size={21} />, title: '按需选择套餐', detail: '按月或按年选购，解析条数和下级主机层级均清晰可见。' },
  { icon: <ServerCog size={21} />, title: '自助解析管理', detail: '订单生效后在线维护 A、AAAA、CNAME、MX、TXT、NS 和 CAA。' },
  { icon: <ShieldCheck size={21} />, title: '安全可靠交付', detail: '邮箱验证、额度原子校验、幂等任务和 DNS 自动对账共同保障业务。' },
]

export function LandingApp() {
  const branding = useSiteSettings()
  return <main className="landing-page">
    <header className="landing-nav"><a className="landing-brand" href="/"><span>{branding.brandMark}</span><strong>{branding.brandName}</strong></a><nav aria-label="首页导航"><a href="#capabilities">产品能力</a><a href="#workflow">接入流程</a><a href="/portal.html">登录</a><a className="landing-nav__cta" href="/portal.html?mode=register">免费注册<ArrowRight size={15} /></a></nav></header>

    <section className="landing-hero">
      <div className="landing-hero__copy"><span className="landing-kicker"><Sparkles size={15} />一站式域名解析服务</span><h1>让每一个业务入口，<br /><em>更快接入、更稳运行</em></h1><p>从域名选择、备案信息确认、套餐购买到 DNS 解析管理，在一个客户门户内完成。无需复杂配置，注册后即可查看可接入资源。</p><div className="landing-hero__actions"><a className="landing-primary" href="/portal.html?mode=register"><UserPlus size={17} />注册并开始接入</a><a className="landing-secondary" href="/portal.html"><LockKeyhole size={17} />已有账号登录</a></div><div className="landing-trust"><span><CheckCircle2 size={14} />备案状态透明</span><span><CheckCircle2 size={14} />套餐额度明确</span><span><CheckCircle2 size={14} />解析变更可追踪</span></div></div>
      <div className="landing-console" aria-label="产品能力预览"><div className="landing-console__bar"><span /><span /><span /><small>客户门户 · 域名接入</small></div><div className="landing-console__body"><div className="landing-console__summary"><span><Cloud size={18} /></span><div><small>平台服务状态</small><strong>解析服务在线</strong></div><i>稳定</i></div><div className="landing-domain-preview"><article><div><strong>example.cn</strong><small>适合企业官网与业务系统</small></div><span className="is-filed">已备案</span></article><article><div><strong>cloud.example</strong><small>开放二级域名接入</small></div><span>待核验</span></article><article><div><strong>api.example.cn</strong><small>客户专属解析服务</small></div><span className="is-filed">已生效</span></article></div><div className="landing-console__footer"><span><Gauge size={16} />实时额度校验</span><span><Zap size={16} />自动 DNS 对账</span></div></div></div>
    </section>

    <section className="landing-metrics" aria-label="平台特点"><div><strong>7</strong><span>种常用 DNS 记录</span></div><div><strong>24h</strong><span>自助解析管理</span></div><div><strong>双重</strong><span>来源与 CSRF 防护</span></div><div><strong>自动</strong><span>任务重试与对账</span></div></section>

    <section className="landing-section" id="capabilities"><header><span>产品能力</span><h2>从选择域名到稳定解析，一条完整业务链路</h2><p>客户只看到需要的信息，管理员统一控制域名资源、备案资料、套餐和服务状态。</p></header><div className="landing-feature-grid">{features.map(feature => <article key={feature.title}><span>{feature.icon}</span><h3>{feature.title}</h3><p>{feature.detail}</p></article>)}</div></section>

    <section className="landing-section landing-workflow" id="workflow"><div><span className="landing-kicker"><Zap size={15} />三步完成接入</span><h2>业务流程简单，但服务边界清晰</h2><p>公开首页负责介绍产品；注册登录后进入独立客户门户；所有域名资料和可售状态由管理端统一维护。</p><a href="/portal.html?mode=register">现在创建账号<ArrowRight size={16} /></a></div><ol><li><span>01</span><div><strong>注册并验证邮箱</strong><p>建立独立客户身份，保护订单与解析资源。</p></div></li><li><span>02</span><div><strong>查看域名与备案信息</strong><p>比较当前可接入域名、备案状态和套餐能力。</p></div></li><li><span>03</span><div><strong>购买并管理解析</strong><p>付款生效后进入解析控制台，随时维护 DNS。</p></div></li></ol></section>

    <section className="landing-final-cta"><div><span><Cloud size={26} /></span><div><h2>准备好接入你的第一个业务域名了吗？</h2><p>注册后查看实时域名资源和备案信息，再选择最适合的解析套餐。</p></div></div><a href="/portal.html?mode=register">进入客户门户<ArrowRight size={17} /></a></section>
    <footer className="landing-footer"><a className="landing-brand" href="/"><span>{branding.brandMark}</span><strong>{branding.brandName}</strong></a><p>域名资源、套餐购买与 DNS 解析管理平台</p><a href="/admin.html">管理端登录</a></footer>
  </main>
}

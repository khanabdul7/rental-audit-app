import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import './App.css'
import { ensureGoogleScript, DRIVE_SCOPE, findAppDataFile, readAppDataFile, createAppDataFile, updateAppDataFile } from './driveSync'
import type { DriveTokenResponse } from './driveSync'

type Customer = { id: string; name: string; phone: string; address: string; notes: string; createdAt: string; updatedAt: string; inRecycleBin?: boolean; isDeleted?: boolean; deletedAt?: string }
type RentalItem = { id: string; name: string; quantity: number; from: string; to: string; perDay: number }
type AuditHistory = { reason: string; timestamp: string }
type ExtraAuditInfo = { id:string; info:string; amount:number }
type Audit = { id: string; customerId: string; items: RentalItem[]; extraInfo: ExtraAuditInfo[]; dispatchRent: string; dispatchAmount: number; dispatchInfoAdded?: boolean; status: 'Draft' | 'Active' | 'Billed' | 'Closed'; createdAt: string; updatedAt?: string; history?: AuditHistory[]; closedAmount?: number; closedNotes?: string; inRecycleBin?: boolean; isDeleted?: boolean; deletedAt?: string }
type RateItem = { id:string; name:string; rate:number }
type StoreData = { customers: Customer[]; audits: Audit[]; itemRates: RateItem[]; storeName: string }
type AdminSession = { email: string; name: string }

function mergeById<T extends {id:string}>(cloud:T[], local:T[]) {
  const cloudIds = new Set(cloud.map(item => item.id))
  return [...cloud, ...local.filter(item => !cloudIds.has(item.id))]
}

function mergeStoreData(cloud: StoreData, local: StoreData): StoreData {
  return {
    ...cloud,
    customers: mergeById(cloud.customers || [], local.customers || []),
    audits: mergeById(cloud.audits || [], local.audits || []),
    itemRates: mergeById(cloud.itemRates || [], local.itemRates || []),
    storeName: cloud.storeName || local.storeName,
  }
}

const DRIVE_TOKEN_KEY = 'rental-drive-token'
const DRIVE_TOKEN_EXPIRY_KEY = 'rental-drive-token-expiry'

declare global {
  interface Window {
    google?: {
      accounts: {
        id: {
          initialize: (config: { client_id: string; callback: (response: { credential: string }) => void }) => void
          renderButton: (element: HTMLElement, options: Record<string, unknown>) => void
        }
        oauth2: {
          initTokenClient: (config: {
            client_id:string
            scope:string
            callback:(response:DriveTokenResponse)=>void
            error_callback?: (error:{type?:string;message?:string})=>void
          }) => { requestAccessToken:(options?:{prompt?:string})=>void }
        }
      }
    }
  }
}

const STORAGE_KEY = 'rental-audit-data'
const SESSION_KEY = 'rental-audit-admin'
const STORE_NAME = 'Matania Building Material Store'
const emptyData: StoreData = { customers: [], audits: [], itemRates: [], storeName: STORE_NAME }

function uid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`
}
function loadData(): StoreData {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Partial<StoreData>
    return {
      ...emptyData,
      ...saved,
      customers: (saved.customers || []).map(c => ({ ...c, inRecycleBin: !!c.inRecycleBin, isDeleted: !!c.isDeleted })),
      audits: (saved.audits || []).map(a => ({ ...a, history: a.history || [], inRecycleBin: !!a.inRecycleBin, isDeleted: !!a.isDeleted })),
      itemRates: saved.itemRates || [],
      storeName: typeof saved.storeName === 'string' && saved.storeName.trim() ? saved.storeName : STORE_NAME,
    }
  }
  catch { return emptyData }
}
function parseJwt(token: string) {
  const payload = token.split('.')[1]
  return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/'))) as { email?: string; name?: string }
}

export default function App() {
  const [data, setData] = useState<StoreData>(loadData)
  const [session, setSession] = useState<AdminSession | null>(() => {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null') } catch { return null }
  })
  const [driveToken,setDriveToken] = useState('')
  const [driveFileId,setDriveFileId] = useState('')
  const [driveStatus,setDriveStatus] = useState(
    (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)
      ? 'Google Drive is not connected'
      : 'Google OAuth client is not configured'
  )
  const driveTokenClient = useRef<{requestAccessToken:(options?:{prompt?:string})=>void}|null>(null)
  const lastUploadedData = useRef('')
  const dataRef = useRef(data)
  useEffect(() => { dataRef.current = data }, [data])
  type AppTab = 'dashboard' | 'customers' | 'audits' | 'rates' | 'recycle' | 'settings'
  const [tab, setTab] = useState<AppTab>('dashboard')
  const [notice, setNotice] = useState('')
  const [navigationPlacement, setNavigationPlacement] = useState<'side'|'top'>(() => localStorage.getItem('navigation-placement') === 'top' ? 'top' : 'side')
  const [drivePromptDismissed,setDrivePromptDismissed] = useState(false)
  const driveConnectedPreference = session ? localStorage.getItem(`drive-connected:${session.email}`) === 'true' : false
  const showDrivePrompt = !!session && !driveConnectedPreference && !drivePromptDismissed

  useEffect(() => { localStorage.setItem('navigation-placement', navigationPlacement) }, [navigationPlacement])

  useEffect(() => { localStorage.setItem(STORAGE_KEY, JSON.stringify(data)) }, [data])

  useEffect(() => {
    if (!session) return
    const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined
    if (!clientId) return
    let active = true

    const connectDrive = async (token:string) => {
      setDriveToken(token)
      setDriveStatus('Loading Google Drive data...')
      try {
        let file = await findAppDataFile(token)
        const localData = dataRef.current
        if (!file) {
          const merged = mergeStoreData(emptyData, localData)
          const created = await createAppDataFile(token,JSON.stringify(merged))
          file = { id:created.id,name:'rental-audit-data.json',modifiedTime:created.modifiedTime || new Date().toISOString() }
          setData(merged)
          lastUploadedData.current = JSON.stringify(merged)
        } else {
          const text = await readAppDataFile(token,file.id)
          let cloudData: StoreData
          try {
            const parsed = JSON.parse(text) as StoreData | {data?:StoreData}
            cloudData = 'data' in parsed && parsed.data ? parsed.data : parsed as StoreData
          } catch {
            cloudData = emptyData
          }
          const merged = mergeStoreData(cloudData, localData)
          setData(merged)
          lastUploadedData.current = JSON.stringify(merged)
          if (JSON.stringify(cloudData) !== JSON.stringify(merged)) {
            await updateAppDataFile(token,file.id,JSON.stringify(merged))
          }
        }
        setDriveFileId(file.id)
        localStorage.setItem(`drive-connected:${session.email}`,'true')
        setDriveStatus('Google Drive connected')
      } catch (error) {
        setDriveStatus(error instanceof Error ? error.message : 'Google Drive sync failed')
      }
    }

    ensureGoogleScript().then(() => {
      if (!active) return
      driveTokenClient.current = window.google?.accounts.oauth2.initTokenClient({
        client_id:clientId,
        scope:DRIVE_SCOPE,
        callback:(response) => {
          if (response.error || !response.access_token) {
            setDriveStatus(response.error_description || 'Google Drive authorization failed')
            return
          }
          const expiresIn = response.expires_in || 3600
          sessionStorage.setItem(DRIVE_TOKEN_KEY,response.access_token)
          sessionStorage.setItem(DRIVE_TOKEN_EXPIRY_KEY,String(Date.now() + expiresIn * 1000))
          void connectDrive(response.access_token)
        },
        error_callback:(error) => setDriveStatus(error.message || 'Google Drive authorization was cancelled'),
      }) || null

      const savedToken = sessionStorage.getItem(DRIVE_TOKEN_KEY)
      const savedExpiry = Number(sessionStorage.getItem(DRIVE_TOKEN_EXPIRY_KEY) || '0')
      if (savedToken && savedExpiry > Date.now()) {
        void connectDrive(savedToken)
      } else if (localStorage.getItem(`drive-connected:${session.email}`) === 'true') {
        driveTokenClient.current?.requestAccessToken({prompt:''})
      }
    }).catch(error => setDriveStatus(error instanceof Error ? error.message : 'Google services failed to load'))
    return () => { active=false }
  }, [session])

  const requestDriveAuthorization = useCallback(() => {
    if (!driveTokenClient.current) { setDriveStatus('Google services are still loading'); return }
    driveTokenClient.current.requestAccessToken({ prompt:'' })
  }, [])

  useEffect(() => {
    if (!driveToken || !driveFileId) return
    const serialized = JSON.stringify(data)
    if (serialized === lastUploadedData.current) return
    setDriveStatus('Saving changes to Google Drive...')
    const timer = window.setTimeout(() => {
      void updateAppDataFile(driveToken,driveFileId,serialized).then(() => {
        lastUploadedData.current = serialized
        setDriveStatus('Google Drive backup is up to date')
      }).catch(error => setDriveStatus(error instanceof Error ? error.message : 'Google Drive backup failed'))
    },1200)
    return () => window.clearTimeout(timer)
  }, [data,driveToken,driveFileId])

  const saveSession = useCallback((next: AdminSession | null) => {
    setSession(next)
    if (!next) { setDriveToken(''); setDriveFileId('') }
    if (next) localStorage.setItem(SESSION_KEY, JSON.stringify(next))
    else localStorage.removeItem(SESSION_KEY)
  }, [])

  if (!session) return <Login onLogin={saveSession} />

  return (
    <div className={`app-shell navigation-${navigationPlacement}`}>
      {showDrivePrompt && <div className="drive-modal-backdrop" role="dialog" aria-modal="true">
        <section className="drive-connect-modal">
          <h3>Connect Google Drive</h3>
          <p>Connect to load and keep this app's data synced with your Google account.</p>
          <div className="actions">
            <button onClick={() => setDrivePromptDismissed(true)}>Not now</button>
            <button onClick={() => { setDrivePromptDismissed(true); requestDriveAuthorization() }}>Connect Google Drive</button>
          </div>
        </section>
      </div>}
      {navigationPlacement === 'side' ? <aside>
        <div className="sidebar-title"><h2>Rental Audit</h2></div>
        <nav>
          <button className={tab === 'dashboard' ? 'active' : ''} onClick={() => setTab('dashboard')}>Dashboard</button>
          <button className={tab === 'customers' ? 'active' : ''} onClick={() => setTab('customers')}>Customers</button>
          <button className={tab === 'audits' ? 'active' : ''} onClick={() => setTab('audits')}>Audits & Bills</button>
          <button className={tab === 'rates' ? 'active' : ''} onClick={() => setTab('rates')}>Item &amp; Rate List</button>
          <button className={tab === 'recycle' ? 'active' : ''} onClick={() => setTab('recycle')}>Recycle Bin</button>
          <button className={tab === 'settings' ? 'active' : ''} onClick={() => setTab('settings')}>Backup & Settings</button>
        </nav>
        <div className="account">
          <span>{session.name}</span>
          <small>{session.email}</small>
          <button onClick={() => saveSession(null)}>Sign out</button>
        </div>
      </aside> : null}
      <main>
        {navigationPlacement === 'top' && <nav className="top-navigation">
          <button className={tab === 'dashboard' ? 'active' : ''} onClick={() => setTab('dashboard')}>Dashboard</button>
          <button className={tab === 'customers' ? 'active' : ''} onClick={() => setTab('customers')}>Customers</button>
          <button className={tab === 'audits' ? 'active' : ''} onClick={() => setTab('audits')}>Audits & Bills</button>
          <button className={tab === 'rates' ? 'active' : ''} onClick={() => setTab('rates')}>Item &amp; Rate List</button>
          <button className={tab === 'recycle' ? 'active' : ''} onClick={() => setTab('recycle')}>Recycle Bin</button>
          <button className={tab === 'settings' ? 'active' : ''} onClick={() => setTab('settings')}>Backup & Settings</button>
        </nav>}
        <header><strong>{tab.charAt(0).toUpperCase() + tab.slice(1)}</strong>{notice && <span className="notice">{notice}</span>}</header>
        {tab === 'dashboard' && <Dashboard data={data} setTab={setTab} />}
        {tab === 'customers' && <Customers data={data} setData={setData} />}
        {tab === 'audits' && <Audits data={data} setData={setData} />}
        {tab === 'rates' && <ItemRateList data={data} setData={setData} />}
        {tab === 'recycle' && <RecycleBin data={data} setData={setData} />}
        {tab === 'settings' && <Settings data={data} setData={setData} setNotice={setNotice} navigationPlacement={navigationPlacement} setNavigationPlacement={setNavigationPlacement} driveStatus={driveStatus} requestDriveAuthorization={requestDriveAuthorization} />}
      </main>
    </div>
  )
}

function Login({ onLogin }: { onLogin: (session: AdminSession) => void }) {
  const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined
  const [error, setError] = useState(clientId ? '' : 'Google sign-in is not configured. Set VITE_GOOGLE_CLIENT_ID in .env.local.')
  useEffect(() => {
    if (!clientId) return
    const script = document.createElement('script')
    script.src = 'https://accounts.google.com/gsi/client'
    script.dataset.googleIdentity = 'true'
    script.async = true
    script.onload = () => {
      window.google?.accounts.id.initialize({
        client_id: clientId,
        callback: (response) => {
          const profile = parseJwt(response.credential)
          const allow = (import.meta.env.VITE_ADMIN_EMAILS as string || '').split(',').map(v => v.trim().toLowerCase()).filter(Boolean)
          if (!profile.email || !allow.includes(profile.email.toLowerCase())) { setError('This Google account is not an authorised Admin.'); return }
          onLogin({ email: profile.email, name: profile.name || profile.email })
        },
      })
      const target = document.getElementById('google-button')
      if (target) window.google?.accounts.id.renderButton(target, { theme: 'outline', size: 'large', width: 260 })
    }
    document.head.appendChild(script)
  }, [clientId, onLogin])
  return <div className="login">
    <div className="login-card">
      <h1>Rental Audit</h1>
      <p>Admin sign-in</p>
      {clientId && <div id="google-button" />}
      {error && <p className="error">{error}</p>}
      {import.meta.env.DEV && (
        <>
          <hr />
          <p>Development trial</p>
          <button type="button" onClick={() => onLogin({ email: 'demo@local', name: 'Demo Admin' })}>
            Continue as Demo Admin
          </button>
          <small className="demo-note">Demo sign-in is available only in development builds.</small>
        </>
      )}
    </div>
  </div>
}

function Dashboard({ data, setTab }: { data: StoreData; setTab: (tab: 'customers' | 'audits' | 'dashboard') => void }) {
  const availableAudits = data.audits.filter(a => !a.inRecycleBin && !a.isDeleted)
  const active = availableAudits.filter(a => a.status === 'Active').length
  const billed = availableAudits.filter(a => a.status === 'Billed').length
  const closed = availableAudits.filter(a => a.status === 'Closed').length
  const recent = [...availableAudits].sort((a,b) => b.createdAt.localeCompare(a.createdAt)).slice(0,5)
  return <div>
    <div className="cards dashboard-cards">
      <button onClick={() => setTab('customers')}><small>Customers</small><strong>{data.customers.filter(c=>!c.inRecycleBin&&!c.isDeleted).length}</strong></button>
      <button onClick={() => setTab('audits')}><small>Active audits</small><strong>{active}</strong></button>
      <button onClick={() => setTab('audits')}><small>Billed audits</small><strong>{billed}</strong></button>
      <button onClick={() => setTab('audits')}><small>Closed audits</small><strong>{closed}</strong></button>
    </div>
    <section className="panel"><h3>Recent audits</h3>{recent.length === 0 ? <p className="muted">No audits yet.</p> : recent.map(a => <div className="list-row" key={a.id}><span>{data.customers.find(c => c.id === a.customerId)?.name || 'Unknown customer'}</span><b>{a.status}</b></div>)}</section>
  </div>
}

function Customers({ data, setData }: { data: StoreData; setData: (data: StoreData) => void }) {
  const [query, setQuery] = useState('')
  const [form, setForm] = useState({ name:'', phone:'', address:'', notes:'' })
  const [editId, setEditId] = useState<string | null>(null)
  const [validationMessage, setValidationMessage] = useState('')
  const [isMobile, setIsMobile] = useState(() => window.matchMedia('(max-width:800px)').matches)
  const [formOpen, setFormOpen] = useState(false)
  useEffect(() => {
    const media = window.matchMedia('(max-width:800px)')
    const update = () => setIsMobile(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  const activeCustomers = data.customers.filter(c => !c.inRecycleBin && !c.isDeleted)
  const shown = activeCustomers.filter(c => `${c.name} ${c.phone} ${c.address}`.toLowerCase().includes(query.toLowerCase()))
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!form.name.trim()) { setValidationMessage('Customer name is required.'); return }
    if (!/^\d+$/.test(form.phone) || form.phone.length !== 10) { setValidationMessage('Contact number should be exactly 10 digits.'); return }
    const duplicate = activeCustomers.some(c =>
      c.id !== editId &&
      (c.name.trim().toLocaleLowerCase() === form.name.trim().toLocaleLowerCase() || c.phone === form.phone)
    )
    if (duplicate) { setValidationMessage('A customer with this name or contact number already exists.'); return }
    setValidationMessage('')
    if (!window.confirm(editId ? 'Update this customer?' : 'Add this customer?')) return
    const now = new Date().toISOString()
    if (editId) setData({ ...data, customers: data.customers.map(c => c.id === editId ? { ...c, ...form, updatedAt: now } : c) })
    else setData({ ...data, customers: [...data.customers, { id: uid(), ...form, createdAt: now, updatedAt: now, inRecycleBin:false, isDeleted:false }] })
    setForm({ name:'', phone:'', address:'', notes:'' }); setEditId(null); setFormOpen(false)
  }
  const edit = (c: Customer) => { setEditId(c.id); setForm({ name:c.name, phone:c.phone, address:c.address, notes:c.notes || '' }); setFormOpen(true); setValidationMessage('') }
  return <div className="grid">
    <details className="panel customer-form" open={isMobile ? formOpen : true} onToggle={e => { if (isMobile) setFormOpen((e.currentTarget as HTMLDetailsElement).open) }}>
      <summary>{editId ? 'Edit customer' : 'New customer'}</summary>
      <form onSubmit={submit} className="form">
        <input required maxLength={20} placeholder="Customer name (max 20)" value={form.name} onChange={e => setForm({...form,name:e.target.value})} />
        <input
          required
          inputMode="numeric"
          pattern="[0-9]{10}"
          maxLength={10}
          placeholder="Contact number (10 digits)"
          value={form.phone}
          onChange={e => {
            const phone = e.target.value.replace(/\D/g,'').slice(0,10)
            setForm({...form,phone})
            if (phone && phone.length !== 10) setValidationMessage('Contact number should be exactly 10 digits.')
            else setValidationMessage('')
          }}
        />
        <textarea maxLength={100} placeholder="Address (max 100)" value={form.address} onChange={e => setForm({...form,address:e.target.value})} />
        <textarea maxLength={100} placeholder="Notes (max 100)" value={form.notes} onChange={e => setForm({...form,notes:e.target.value})} />
        {validationMessage && <p className="validation-error" role="alert">{validationMessage}</p>}
        <button>{editId ? 'Update customer' : 'Add customer'}</button>
      </form>
    </details>
    <section className="panel"><h3>Customers <span className="count-badge">{activeCustomers.length}</span></h3><input className="search" placeholder="Search customers" value={query} onChange={e => setQuery(e.target.value)} />
      <div className="records-scroll customer-records">
      {shown.map(c => <div className="list-row" key={c.id}><div><b>{c.name}</b><small>{c.phone} · {c.address}</small>{c.notes && <small>Note: {c.notes}</small>}<small>Created: {c.createdAt ? new Date(c.createdAt).toLocaleString() : '—'} · Updated: {c.updatedAt ? new Date(c.updatedAt).toLocaleString() : '—'}</small></div><div className="actions"><button onClick={() => edit(c)}>Edit</button><button className="danger" onClick={() => { if (window.confirm(`Move ${c.name} to Recycle Bin?`)) setData({...data,customers:data.customers.map(x => x.id === c.id ? {...x,inRecycleBin:true,deletedAt:new Date().toISOString()} : x)}) }}>Delete</button></div></div>)}
      </div>
    </section>
  </div>
}

function Audits({ data, setData }: { data: StoreData; setData: (data: StoreData) => void }) {
  const [customerId, setCustomerId] = useState('')
  const [status, setStatus] = useState<Audit['status']>('Active')
  const [entryMode,setEntryMode] = useState<'item'|'extra'>('item')
  const [items, setItems] = useState<RentalItem[]>([])
  const [item, setItem] = useState({ name:'', quantity:'1', from:'', to:'', perDay:'' })
  const [dispatchRent,setDispatchRent] = useState('')
  const [dispatchAmount,setDispatchAmount] = useState('')
  const [extraInfo,setExtraInfo] = useState<ExtraAuditInfo[]>([])
  const [editId, setEditId] = useState<string | null>(null)
  const [pdfUrl, setPdfUrl] = useState('')
  const [pdfAuditId, setPdfAuditId] = useState('')
  const [auditValidation, setAuditValidation] = useState('')
  const [closedAmount, setClosedAmount] = useState('')
  const [closedNotes, setClosedNotes] = useState('')
  const [countPeriod, setCountPeriod] = useState<'month'|'year'|'total'>('month')
  const [historyAuditId, setHistoryAuditId] = useState<string | null>(null)
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false)

  useEffect(() => () => { if (pdfUrl) URL.revokeObjectURL(pdfUrl) }, [pdfUrl])

  const itemFilled = !!item.name.trim() || !!item.quantity || !!item.perDay || !!item.from || !!item.to
  const infoFilled = !!dispatchRent.trim() || !!dispatchAmount
  const addEntry = () => {
    if (entryMode === 'item') {
      if (!item.name.trim()) { setAuditValidation('Item name is required.'); return }
      if (item.name.length > 30) { setAuditValidation('Item name cannot exceed 30 characters.'); return }
      if (!item.quantity || Number(item.quantity) < 1) { setAuditValidation('Quantity must be greater than 0.'); return }
      if (!item.perDay || Number(item.perDay) <= 0) { setAuditValidation('1 Item Amount/Day must be greater than 0.'); return }
      if (!item.from) { setAuditValidation('From date is required.'); return }
      if (!item.to) { setAuditValidation('To date is required.'); return }
      if (item.from > item.to) { setAuditValidation('From date cannot be greater than To date.'); return }
      setItems([...items,{ id:uid(), name:item.name, quantity:Number(item.quantity)||1, from:item.from, to:item.to, perDay:Number(item.perDay)||0 }])
      setItem({ name:'', quantity:'1', from:'', to:'', perDay:'' })
    } else {
      if (!dispatchRent.trim()) { setAuditValidation('Extra info is required.'); return }
      if (!dispatchAmount || Number(dispatchAmount) <= 0) { setAuditValidation('Extra amount must be greater than 0.'); return }
      setExtraInfo([...extraInfo,{id:uid(),info:dispatchRent.trim(),amount:Number(dispatchAmount)}])
      setDispatchRent('')
      setDispatchAmount('')
    }
    setAuditValidation('')
  }
  const addButtonLabel = entryMode === 'item' ? 'Add item' : 'Add extra charges'
  const create = (skipCloseConfirm=false) => {
    if (!customerId) { setAuditValidation('Please select a customer.'); return }
    if (status !== 'Closed' && items.length === 0) { setAuditValidation('Please add at least one rental item.'); return }
    if (status === 'Closed' && (!closedAmount || !/^(?:\d+|\d*\.\d+)$/.test(closedAmount) || Number(closedAmount) < 0)) {
      setAuditValidation('Amount received is required for a closed audit and must be numeric.')
      return
    }
    setAuditValidation('')
    if (status === 'Closed' && !skipCloseConfirm) { setCloseConfirmOpen(true); return }
    const confirmed = status === 'Closed' ? true : window.confirm(editId ? 'Update this audit?' : 'Create this audit?')
    if (!confirmed) return
    setCloseConfirmOpen(false)
    const now = new Date().toISOString()
    if (editId) {
      if (status === 'Closed') {
        setData({ ...data, audits:data.audits.map(a => a.id === editId ? { ...a, customerId, items, extraInfo, dispatchRent:'', dispatchAmount:0, status, updatedAt:now, closedAmount:Number(closedAmount), closedNotes, history:[...(a.history || []),{reason:'Audit closed',timestamp:now}] } : a) })
      } else {
      const reason = window.prompt('Enter update reason for this audit:')
      if (!reason?.trim()) { setAuditValidation('Update reason is required.'); return }
      setData({ ...data, audits:data.audits.map(a => a.id === editId ? { ...a, customerId, items, extraInfo, dispatchRent:'', dispatchAmount:0, status, updatedAt:now, history:[...(a.history || []),{reason:reason.trim(),timestamp:now}] } : a) })
      }
    } else setData({ ...data, audits:[...data.audits,{ id:uid(), customerId, items, extraInfo, dispatchRent:'', dispatchAmount:0, status, createdAt:now, closedAmount:status === 'Closed' ? Number(closedAmount) : undefined, closedNotes:status === 'Closed' ? closedNotes : undefined, history:[], inRecycleBin:false,isDeleted:false }] })
    setCustomerId(''); setItems([]); setExtraInfo([]); setEditId(null); setClosedAmount(''); setClosedNotes(''); setDispatchRent(''); setDispatchAmount('')
  }
  const editAudit = (a: Audit) => {
    setEditId(a.id); setCustomerId(a.customerId); setStatus(a.status); setItems(a.items.map(i => ({...i}))); setExtraInfo(a.extraInfo || (a.dispatchRent || a.dispatchAmount ? [{id:uid(),info:a.dispatchRent || '-',amount:a.dispatchAmount || 0}] : [])); setDispatchRent(''); setDispatchAmount(''); setClosedAmount(a.closedAmount?.toString() || ''); setClosedNotes(a.closedNotes || '')
  }
  const makePdf = async (a: Audit) => {
    const { jsPDF } = await import('jspdf')
    const customer = data.customers.find(c => c.id === a.customerId)
    const doc = new jsPDF({ unit:'mm', format:'a4' })
    const pageWidth = doc.internal.pageSize.getWidth()
    const themeBlue = [37,99,235] as const
    const borderGray = [190,198,210] as const

    doc.setDrawColor(...themeBlue)
    doc.setLineWidth(0.6)
    doc.line(14, 8, pageWidth - 14, 8)
    doc.line(14, 31, pageWidth - 14, 31)
    doc.setFontSize(18)
    doc.setTextColor(...themeBlue)
    doc.text(data.storeName || STORE_NAME, pageWidth / 2, 20, { align:'center' })
    doc.setDrawColor(...borderGray)
    doc.setLineWidth(0.25)
    doc.line(14, 25, pageWidth - 14, 25)
    doc.setFontSize(10)
    doc.setTextColor(30,41,59)
    doc.text(`Bill generated: ${new Date().toLocaleString()}`, 14, 38)
    doc.text(`Customer: ${customer?.name || ''}`, 14, 45)
    doc.text(`Phone: ${customer?.phone || ''}`, 14, 51)
    doc.text(`Address: ${customer?.address || ''}`, 14, 57)

    const left = 14
    const widths = [12, 31, 11, 23, 23, 20, 34, 28]
    const headers = ['S.No', 'Item Name', 'Qty', 'From', 'To', 'Total Days', '1 Item Amount/Day', 'Total']
    let y = 68
    const drawRow = (values: string[], rowY: number, height: number, header=false) => {
      let x = left
      doc.setTextColor(header ? 255 : 30, header ? 255 : 41, header ? 255 : 59)
      doc.setFont('helvetica', header ? 'bold' : 'normal')
      doc.setFontSize(header ? 7.5 : 8)
      values.forEach((value,index) => {
        if (header) doc.setFillColor(50,66,101)
        else doc.setFillColor(255,255,255)
        doc.setDrawColor(...borderGray)
        doc.setLineWidth(0.18)
        doc.rect(x,rowY,widths[index],height,'FD')
        doc.text(value, x + widths[index]/2, rowY + height/2 + 2, { align:'center', maxWidth: widths[index]-2 })
        x += widths[index]
      })
      doc.setTextColor(30,41,59)
    }
    drawRow(headers,y,12,true); y += 12
    let grandTotal = 0
    a.items.forEach((i,index) => {
      const fromTime = Date.parse(`${i.from}T00:00:00Z`)
      const toTime = Date.parse(`${i.to}T00:00:00Z`)
      const days = Math.max(1, Math.round((toTime-fromTime)/86400000) + 1)
      const total = i.quantity*i.perDay*days
      grandTotal += total
      drawRow([String(index+1),i.name,String(i.quantity),i.from,i.to,String(days),i.perDay.toFixed(2),total.toFixed(2)],y,11); y += 11
    })
    const extraRows = a.extraInfo || (a.dispatchInfoAdded && (a.dispatchRent || a.dispatchAmount) ? [{id:'legacy',info:a.dispatchRent || '-',amount:a.dispatchAmount || 0}] : [])
    extraRows.forEach((extra,index) => {
      const extraRowValues = [String(a.items.length + index + 1),extra.info,'-','-','-','-','-',extra.amount.toFixed(2)]
      drawRow(extraRowValues,y,11); y += 11
    })
    const billRowY = y
    const extraTotal = extraRows.reduce((sum,extra) => sum + extra.amount,0)
    const billAmount = grandTotal + extraTotal
    doc.setFillColor(50,66,101)
    doc.setDrawColor(...borderGray)
    doc.rect(left,billRowY,widths.reduce((a,b)=>a+b,0),11,'FD')
    doc.setFont('helvetica','bold')
    doc.setFontSize(10)
    doc.setTextColor(255,255,255)
    doc.text('Bill Amount', left+128, billRowY+7.5, { align:'right' })
    doc.text(billAmount.toFixed(2), left+175, billRowY+7.5, { align:'right' })
    return doc
  }
  const bill = async (a: Audit) => {
    const doc = await makePdf(a)
    doc.save(`bill-${a.id.slice(0,8)}-${Date.now()}.pdf`)
  }
  const viewPdf = async (a: Audit) => {
    const mobile = window.matchMedia('(max-width:800px)').matches
    const mobileWindow = mobile ? window.open('about:blank', '_blank') : null
    const doc = await makePdf(a)
    if (pdfUrl) URL.revokeObjectURL(pdfUrl)
    const url = URL.createObjectURL(doc.output('blob'))
    if (mobileWindow) {
      mobileWindow.location.href = url
      window.setTimeout(() => URL.revokeObjectURL(url), 60000)
      return
    }
    setPdfUrl(url); setPdfAuditId(a.id)
  }
  const activeAudits = data.audits.filter(a => !a.inRecycleBin && !a.isDeleted)
  const [countReference] = useState(() => new Date())
  const now = countReference
  const periodCount = countPeriod === 'month'
    ? activeAudits.filter(a => { const d=new Date(a.createdAt); return d.getMonth()===now.getMonth() && d.getFullYear()===now.getFullYear() }).length
    : countPeriod === 'year'
      ? activeAudits.filter(a => new Date(a.createdAt).getFullYear()===now.getFullYear()).length
      : activeAudits.length
  return <div className="grid">
    <section className="panel"><h3>{editId ? 'Edit rental audit' : 'New rental audit'}</h3>
      <div className="form">
        <select value={customerId} onChange={e => setCustomerId(e.target.value)}><option value="">Select customer</option>{data.customers.filter(c => !c.inRecycleBin && !c.isDeleted).map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
        <select value={status} onChange={e => setStatus(e.target.value as Audit['status'])}><option>Draft</option><option>Active</option><option>Billed</option><option>Closed</option></select>
        {status === 'Closed' ? <>
          <input type="number" min="0" step="1" inputMode="numeric" placeholder="Amount received" value={closedAmount} onChange={e => setClosedAmount(e.target.value.replace(/[^0-9]/g,''))} />
          <textarea maxLength={200} placeholder="Closed audit notes (optional)" value={closedNotes} onChange={e => setClosedNotes(e.target.value)} />
          {auditValidation && <p className="validation-error" role="alert">{auditValidation}</p>}
          <button type="button" onClick={() => create()}>{editId ? 'Close audit' : 'Close audit'}</button>
        </> : <>
          <fieldset className="entry-mode"><legend>Entry type</legend><label><input type="radio" name="entryMode" value="item" checked={entryMode==='item'} onChange={() => setEntryMode('item')} /> Add Item</label><label><input type="radio" name="entryMode" value="extra" checked={entryMode==='extra'} onChange={() => setEntryMode('extra')} /> Extra Charges</label></fieldset>
          {entryMode === 'item' ? <>
            <input maxLength={30} placeholder="Item name (max 30)" value={item.name} onChange={e => setItem({...item,name:e.target.value})} />
            <div className="row"><input type="number" min="1" step="1" placeholder="Qty" value={item.quantity} onChange={e => setItem({...item,quantity:e.target.value})} /><input type="number" min="0" step="1" placeholder="1 Item Amount/Day" value={item.perDay} onChange={e => setItem({...item,perDay:e.target.value})} /></div>
            <div className="row"><label className="date-field"><span>From</span><input type="date" aria-label="From date" value={item.from} onChange={e => setItem({...item,from:e.target.value})} /></label><label className="date-field"><span>To</span><input type="date" aria-label="To date" value={item.to} onChange={e => setItem({...item,to:e.target.value})} /></label></div>
          </> : <>
            <input type="text" maxLength={100} placeholder="Extra info" value={dispatchRent} onChange={e => setDispatchRent(e.target.value)} />
            <input type="number" min="0" step="1" inputMode="numeric" placeholder="Extra amount" value={dispatchAmount} onChange={e => setDispatchAmount(e.target.value.replace(/[^0-9]/g,''))} />
          </>}
          <button type="button" onClick={addEntry} disabled={entryMode==='item' ? !itemFilled : !infoFilled}>{addButtonLabel}</button>
          {items.map(i => <div className="list-row" key={i.id}><span>{i.name} × {i.quantity}</span><button onClick={() => setItems(items.filter(x => x.id !== i.id))}>Remove</button></div>)}
          {extraInfo.map(i => <div className="list-row" key={i.id}><span>{i.info} · {i.amount}</span><button onClick={() => setExtraInfo(extraInfo.filter(x => x.id !== i.id))}>Remove</button></div>)}
          {auditValidation && <p className="validation-error" role="alert">{auditValidation}</p>}
          <button type="button" onClick={() => create()}>{editId ? 'Update audit' : 'Create audit'}</button>
        </>}
      </div>
    </section>
    <section className="panel">
      <div className="section-heading"><h3>Audits</h3><div className="count-toggle"><button className={countPeriod==='month'?'active':''} onClick={() => setCountPeriod('month')}>Month</button><button className={countPeriod==='year'?'active':''} onClick={() => setCountPeriod('year')}>Year</button><button className={countPeriod==='total'?'active':''} onClick={() => setCountPeriod('total')}>Total</button><strong>{periodCount}</strong></div></div>
      <div className="records-scroll audit-records">{activeAudits.map(a => <div className="list-row audit" key={a.id}><div><b>{data.customers.find(c => c.id === a.customerId)?.name || 'Unknown'}</b><small>{a.status} · {a.items.length} item(s)</small>{(a.extraInfo || []).map(extra => <small key={extra.id}>{extra.info} · {extra.amount.toFixed(2)}</small>)}</div><div className="actions"><button disabled={a.status==='Closed'} onClick={() => editAudit(a)}>Edit</button>{(a.history?.length || 0)>0 && <button onClick={() => setHistoryAuditId(a.id)}>History</button>}<button onClick={() => viewPdf(a)}>View PDF</button><button onClick={() => bill(a)}>Generate PDF</button><button className="danger" onClick={() => { if(window.confirm('Move this audit to Recycle Bin?')) setData({...data,audits:data.audits.map(x=>x.id===a.id?{...x,inRecycleBin:true,deletedAt:new Date().toISOString()}:x)}) }}>Delete</button></div></div>)}</div>
    </section>
    {historyAuditId && <div className="modal-backdrop" role="dialog" aria-modal="true" onMouseDown={e=>{ if(e.target===e.currentTarget) setHistoryAuditId(null) }}>
      <section className="history-modal">
        <div className="pdf-heading"><h3>Audit update history</h3><button onClick={() => setHistoryAuditId(null)}>Close</button></div>
        <div className="history-modal-content">
          <table><thead><tr><th>#</th><th>Updated At</th><th>Reason</th></tr></thead><tbody>{(activeAudits.find(a=>a.id===historyAuditId)?.history || []).map((h,index)=><tr key={`${h.timestamp}-${index}`}><td>{index+1}</td><td>{new Date(h.timestamp).toLocaleString()}</td><td>{h.reason}</td></tr>)}</tbody></table>
        </div>
      </section>
    </div>}
    {pdfUrl && <section className="panel pdf-viewer"><div className="pdf-heading"><h3>Audit PDF</h3><button onClick={() => { URL.revokeObjectURL(pdfUrl); setPdfUrl(''); setPdfAuditId('') }}>Close</button></div><iframe title={`Audit PDF ${pdfAuditId}`} src={pdfUrl} /></section>}
    {closeConfirmOpen && <div className="modal-backdrop" role="dialog" aria-modal="true"><section className="close-confirm-modal"><h3>Mark this audit as closed?</h3><p className="close-warning">This cannot be undone later.</p><div className="actions"><button onClick={() => setCloseConfirmOpen(false)}>Cancel</button><button onClick={() => create(true)}>Close audit</button></div></section></div>}
  </div>
}

function ItemRateList({ data, setData }: { data: StoreData; setData: (data: StoreData) => void }) {
  const [name,setName]=useState('')
  const [rate,setRate]=useState('')
  const [message,setMessage]=useState('')
  const add=()=>{
    if(!name.trim()){setMessage('Item name is required.');return}
    if(!rate || Number(rate)<=0){setMessage('Rate must be greater than 0.');return}
    setData({...data,itemRates:[...(data.itemRates||[]),{id:uid(),name:name.trim(),rate:Number(rate)}]})
    setName('');setRate('');setMessage('')
  }
  return <div className="grid">
    <section className="panel"><h3>Add item &amp; rate</h3><div className="form"><input maxLength={30} placeholder="Item name" value={name} onChange={e=>setName(e.target.value)} /><input type="number" min="1" step="1" placeholder="Rate per day" value={rate} onChange={e=>setRate(e.target.value.replace(/[^0-9]/g,''))} />{message&&<p className="validation-error">{message}</p>}<button onClick={add}>Add</button></div></section>
    <section className="panel"><h3>Item &amp; Rate List</h3><div className="records-scroll">{(data.itemRates||[]).map(i=><div className="list-row" key={i.id}><div><b>{i.name}</b><small>{i.rate.toFixed(2)} / day</small></div><button className="danger" onClick={()=>setData({...data,itemRates:data.itemRates.filter(x=>x.id!==i.id)})}>Delete</button></div>)}</div></section>
  </div>
}

function RecycleBin({ data, setData }: { data: StoreData; setData: (data: StoreData) => void }) {
  const customers = data.customers.filter(c => c.inRecycleBin && !c.isDeleted)
  const audits = data.audits.filter(a => a.inRecycleBin && !a.isDeleted)
  const restoreCustomer = (id:string) => setData({...data,customers:data.customers.map(c=>c.id===id?{...c,inRecycleBin:false,deletedAt:undefined}:c)})
  const restoreAudit = (id:string) => setData({...data,audits:data.audits.map(a=>a.id===id?{...a,inRecycleBin:false,deletedAt:undefined}:a)})
  const permanentlyDelete = (type:'customer'|'audit', id:string) => {
    if (!window.confirm('Permanently delete this record? This cannot be undone.')) return
    if (type==='customer') setData({...data,customers:data.customers.map(c=>c.id===id?{...c,isDeleted:true,inRecycleBin:false}:c)})
    else setData({...data,audits:data.audits.map(a=>a.id===id?{...a,isDeleted:true,inRecycleBin:false}:a)})
  }
  return <div className="grid">
    <section className="panel"><h3>Deleted Customers</h3>{customers.length===0?<p className="muted">No deleted customers.</p>:customers.map(c=><div className="list-row" key={c.id}><div><b>{c.name}</b><small>{c.phone}</small></div><div className="actions"><button onClick={()=>restoreCustomer(c.id)}>Restore</button><button className="danger" onClick={()=>permanentlyDelete('customer',c.id)}>Delete permanently</button></div></div>)}</section>
    <section className="panel"><h3>Deleted Audits</h3>{audits.length===0?<p className="muted">No deleted audits.</p>:audits.map(a=><div className="list-row" key={a.id}><div><b>{data.customers.find(c=>c.id===a.customerId)?.name || 'Unknown'}</b><small>{a.status}</small></div><div className="actions"><button onClick={()=>restoreAudit(a.id)}>Restore</button><button className="danger" onClick={()=>permanentlyDelete('audit',a.id)}>Delete permanently</button></div></div>)}</section>
  </div>
}

function Settings({ data, setData, setNotice, navigationPlacement, setNavigationPlacement, driveStatus, requestDriveAuthorization }: { data: StoreData; setData: (data: StoreData) => void; setNotice: (notice: string) => void; navigationPlacement:'side'|'top'; setNavigationPlacement:(placement:'side'|'top')=>void; driveStatus:string; requestDriveAuthorization:()=>void }) {
  const [restoreText, setRestoreText] = useState('')
  const backup = () => {
    const blob = new Blob([JSON.stringify({ ...data, exportedAt:new Date().toISOString() }, null, 2)], { type:'application/json' })
    const url = URL.createObjectURL(blob); const a = document.createElement('a')
    a.href=url; a.download=`rental-backup-${new Date().toISOString().replace(/[:.]/g,'-')}.json`; a.click(); URL.revokeObjectURL(url)
  }
  const restore = () => {
    try {
      const parsed = JSON.parse(restoreText) as StoreData
      if (!Array.isArray(parsed.customers) || !Array.isArray(parsed.audits)) throw new Error()
      if (!window.confirm('Replace all data on this device with this backup?')) return
      setData({ customers:parsed.customers, audits:parsed.audits, itemRates:parsed.itemRates || [], storeName:parsed.storeName || STORE_NAME }); setNotice('Backup restored'); setRestoreText('')
    } catch { setNotice('Invalid backup JSON') }
  }
  const readFile = (file?: File) => file?.text().then(setRestoreText)
  return <div className="grid">
    <section className="panel"><h3>Google Drive backup</h3><p>{driveStatus}</p><button onClick={requestDriveAuthorization}>Connect Google Drive</button></section>
    <section className="panel"><h3>Navigation</h3><label>Menu placement<select value={navigationPlacement} onChange={e => setNavigationPlacement(e.target.value as 'side'|'top')}><option value="side">Side</option><option value="top">Top</option></select></label></section>
    <section className="panel"><h3>Store settings</h3><label>Store name<input maxLength={60} value={data.storeName} onChange={e => setData({...data,storeName:e.target.value})} /></label></section>
    <section className="panel"><h3>Backup & restore</h3><p>Transfer via timestamped JSON. Restore replaces data on this device after confirmation.</p><button onClick={backup}>Download timestamped backup</button>
      <input type="file" accept="application/json" onChange={e => readFile(e.target.files?.[0])} />
      <textarea placeholder="Or paste backup JSON here" value={restoreText} onChange={e => setRestoreText(e.target.value)} />
      <button onClick={restore}>Restore backup</button>
    </section>
  </div>
}

import { useCallback, useEffect, useState, type FormEvent } from "react"
import { Check, Copy, ExternalLink, Globe, KeyRound, Loader2, RefreshCw, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { errorMessage, formatSize, type RemoteAccessState, type TailscaleStatus } from "@/library"

const CACHE_LIMITS_MB = [128, 256, 512, 1024, 2048] as const
const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download"

function generatePassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("")
}

export function RemoteAccessSettings() {
  const desktop = window.desktop
  const [state, setState] = useState<RemoteAccessState | null>(null)
  const [tailscale, setTailscale] = useState<TailscaleStatus | null>(null)
  const [tailscaleBusy, setTailscaleBusy] = useState(false)
  const [enabled, setEnabled] = useState(false)
  const [port, setPort] = useState("3847")
  const [bindLan, setBindLan] = useState(false)
  const [preventSleep, setPreventSleep] = useState(true)
  const [transcodeMaxMb, setTranscodeMaxMb] = useState(512)
  const [password, setPassword] = useState("")
  const [saving, setSaving] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const [copied, setCopied] = useState("")

  const hydrate = (next: RemoteAccessState) => {
    setState(next)
    setEnabled(next.settings.enabled)
    setPort(String(next.settings.port))
    setBindLan(next.settings.bindLan)
    setPreventSleep(next.settings.preventSleep)
    setTranscodeMaxMb(next.settings.transcodeMaxMb)
  }

  const refreshTailscale = useCallback(async () => {
    if (!desktop) return
    setTailscaleBusy(true)
    try {
      setTailscale(await desktop.tailscaleStatus())
    } catch { /* keep previous status */ }
    finally { setTailscaleBusy(false) }
  }, [desktop])

  useEffect(() => {
    if (!desktop) return
    let active = true
    const unsubscribe = desktop.onRemoteState((next) => { if (active) setState(next) })
    desktop.remoteState().then((next) => { if (active) hydrate(next) }).catch(() => {})
    return () => { active = false; unsubscribe() }
  }, [desktop])

  useEffect(() => {
    if (!desktop || !state?.running) return
    void refreshTailscale()
  }, [desktop, state?.running, state?.port, refreshTailscale])

  if (!desktop) return <p className="muted">Disponível no aplicativo desktop.</p>
  if (!state) return <p className="muted">Carregando…</p>

  const copyText = (key: string, value: string) => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(key)
      window.setTimeout(() => setCopied((current) => (current === key ? "" : current)), 1800)
    }).catch(() => {})
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    setError("")
    setMessage("")
    try {
      const next = await desktop.updateRemote({
        enabled,
        port: Number(port),
        bindLan,
        preventSleep,
        transcodeMaxMb,
        ...(password.trim() ? { password: password.trim() } : {}),
      })
      hydrate(next)
      setPassword("")
      setMessage(next.running ? "Acesso remoto ativo e salvo." : "Configurações de acesso remoto salvas.")
    } catch (caught) {
      setError(errorMessage(caught, "Não foi possível salvar as configurações de acesso remoto."))
    } finally {
      setSaving(false)
    }
  }

  const handleClearCache = async () => {
    setClearing(true)
    setError("")
    setMessage("")
    try {
      const next = await desktop.clearTranscodeCache()
      setState(next)
      setMessage("Cache de transcodificação limpo.")
    } catch (caught) {
      setError(errorMessage(caught, "Não foi possível limpar o cache."))
    } finally {
      setClearing(false)
    }
  }

  const handleTailscaleEnable = async () => {
    setTailscaleBusy(true)
    setError("")
    try {
      setTailscale(await desktop.enableTailscaleServe())
    } catch (caught) {
      setError(errorMessage(caught, "Não foi possível ativar o Tailscale Serve."))
    } finally {
      setTailscaleBusy(false)
    }
  }

  const handleTailscaleDisable = async () => {
    setTailscaleBusy(true)
    setError("")
    try {
      setTailscale(await desktop.disableTailscaleServe())
    } catch (caught) {
      setError(errorMessage(caught, "Não foi possível desativar o Tailscale Serve."))
    } finally {
      setTailscaleBusy(false)
    }
  }

  const openTailscaleExternal = (url: string) => {
    void desktop.openTailscaleUrl(url).catch((caught) => {
      setError(errorMessage(caught, "Não foi possível abrir o endereço no navegador."))
    })
  }

  return <form className="indexer-form remote-settings" onSubmit={(event) => void handleSubmit(event)}>
    <div className="remote-status-row">
      <span className={`remote-badge ${state.running ? "active" : ""}`}>
        {state.running ? `Ativo na porta ${state.port}` : "Desativado"}
      </span>
      {state.preventingSleep ? <span className="muted">Suspensão bloqueada</span> : null}
    </div>

    <p className="muted">
      Libera sua biblioteca (arquivos locais e YouTube) para ouvir no celular fora de casa via Tailscale ou Wi-Fi local, com transcodificação AAC para economizar 4G no iPhone.
    </p>

    {!state.ffmpegAvailable ? (
      <p className="muted discover-error" role="status">
        O ffmpeg não foi encontrado no sistema. A biblioteca ainda funciona, mas a transcodificação móvel (128k/192k) e lives do YouTube exigem o ffmpeg instalado.
      </p>
    ) : null}

    <label className="remote-check">
      <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
      <span>Ativar servidor de acesso remoto</span>
    </label>

    <div className="form-field">
      <label className="field-label" htmlFor="remote-password">Senha de acesso</label>
      <div className="remote-inline">
        <Input
          id="remote-password"
          type="password"
          autoComplete="new-password"
          placeholder={state.settings.passwordSet ? "•••••••• (salva — preencha apenas para trocar)" : "Defina uma senha forte"}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
        <Button type="button" variant="outline" size="sm" onClick={() => setPassword(generatePassword())}>
          <KeyRound size={15} />Gerar
        </Button>
        {password ? (
          <Button type="button" variant="outline" size="icon-sm" aria-label="Copiar senha" onClick={() => copyText("password", password)}>
            {copied === "password" ? <Check size={15} /> : <Copy size={15} />}
          </Button>
        ) : null}
      </div>
      <span className="muted">Armazenada criptografada neste computador e exigida para entrar pelo celular.</span>
    </div>

    <div className="remote-grid">
      <div className="form-field">
        <label className="field-label" htmlFor="remote-port">Porta HTTP</label>
        <Input id="remote-port" type="number" min={1024} max={65535} value={port} onChange={(event) => setPort(event.target.value)} />
      </div>
      <div className="form-field">
        <label className="field-label" htmlFor="remote-cache-limit">Cache de transcodificação</label>
        <select id="remote-cache-limit" className="selection-select remote-select" value={transcodeMaxMb} onChange={(event) => setTranscodeMaxMb(Number(event.target.value))}>
          {CACHE_LIMITS_MB.map((mb) => (
            <option key={mb} value={mb}>{mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}</option>
          ))}
        </select>
      </div>
    </div>

    <label className="remote-check">
      <input type="checkbox" checked={bindLan} onChange={(event) => setBindLan(event.target.checked)} />
      <span>Aceitar conexões na rede local (Wi-Fi — 0.0.0.0). Deixe desmarcado para usar apenas com Tailscale (127.0.0.1).</span>
    </label>

    <label className="remote-check">
      <input type="checkbox" checked={preventSleep} onChange={(event) => setPreventSleep(event.target.checked)} />
      <span>Impedir que o computador suspenda enquanto o acesso remoto estiver ativo</span>
    </label>

    <div className="sheet-actions">
      <Button type="submit" disabled={saving}>
        {saving ? <Loader2 className="spin" size={16} /> : null}
        Salvar e aplicar
      </Button>
      <Button type="button" variant="outline" disabled={clearing || state.cache.files === 0} onClick={() => void handleClearCache()}>
        {clearing ? <Loader2 className="spin" size={16} /> : <Trash2 size={15} />}
        Limpar cache ({state.cache.files ? `${state.cache.files} arq. · ${formatSize(state.cache.bytes)}` : "vazio"})
      </Button>
    </div>

    {state.error ? <p className="muted discover-error" role="alert">{state.error}</p> : null}
    {error ? <p className="muted discover-error" role="alert">{error}</p> : null}
    {message ? <p className="muted discover-ok" role="status">{message}</p> : null}

    {state.running ? (
      <div className="remote-connect-box">
        <div className="remote-connect-header">
          <strong>Conectar no iPhone (Tailscale HTTPS)</strong>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Atualizar status do Tailscale" disabled={tailscaleBusy} onClick={() => void refreshTailscale()}>
            <RefreshCw size={14} className={tailscaleBusy ? "spin" : ""} />
          </Button>
        </div>

        {!tailscale ? (
          <p className="muted">Verificando Tailscale neste computador…</p>
        ) : !tailscale.installed ? (
          <>
            <p className="muted">O Tailscale não foi encontrado neste computador. Instale o Tailscale no PC e no iPhone para gerar um endereço HTTPS privado sem abrir portas no roteador.</p>
            <div className="sheet-actions">
              <Button type="button" variant="outline" size="sm" onClick={() => openTailscaleExternal(TAILSCALE_DOWNLOAD_URL)}>
                <ExternalLink size={14} />Baixar Tailscale
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={tailscaleBusy} onClick={() => void refreshTailscale()}>
                Verificar novamente
              </Button>
            </div>
          </>
        ) : !tailscale.running ? (
          <>
            <p className="muted">O Tailscale está instalado, mas não está conectado (status: {tailscale.backendState}). Abra o aplicativo do Tailscale, faça login e clique em verificar novamente.</p>
            <div className="sheet-actions">
              <Button type="button" variant="outline" size="sm" disabled={tailscaleBusy} onClick={() => void refreshTailscale()}>
                <RefreshCw size={14} className={tailscaleBusy ? "spin" : ""} />Verificar novamente
              </Button>
            </div>
          </>
        ) : tailscale.httpsUrl ? (
          <>
            <div className="remote-status-row">
              <span className="remote-badge active">HTTPS ativo no Tailscale</span>
            </div>
            <p className="muted">Abra este endereço no Safari do iPhone (adicione à Tela de Início) ou cole no Amperfy / Arpeggi:</p>
            <div className="remote-code-row">
              <code className="settings-path">{tailscale.httpsUrl}</code>
              <Button type="button" variant="outline" size="icon-sm" aria-label="Copiar endereço HTTPS" onClick={() => copyText("httpsUrl", tailscale.httpsUrl!)}>
                {copied === "httpsUrl" ? <Check size={15} /> : <Copy size={15} />}
              </Button>
            </div>
            <div className="sheet-actions">
              <Button type="button" variant="outline" size="sm" disabled={tailscaleBusy} onClick={() => void handleTailscaleDisable()}>
                {tailscaleBusy ? <Loader2 className="spin" size={14} /> : null}
                Desativar publicação Tailscale
              </Button>
            </div>
          </>
        ) : (
          <>
            <p className="muted">
              Tailscale conectado{tailscale.dnsName ? ` (${tailscale.dnsName})` : ""}. Clique abaixo para publicar o Playmio com HTTPS automático sem usar o terminal:
            </p>
            {tailscale.needsHttpsCert ? (
              <p className="muted">Dica: ative “MagicDNS” e “HTTPS Certificates” nas configurações DNS do painel do Tailscale se o certificado ainda não estiver habilitado.</p>
            ) : null}
            <div className="sheet-actions">
              <Button type="button" size="sm" disabled={tailscaleBusy} onClick={() => void handleTailscaleEnable()}>
                {tailscaleBusy ? <Loader2 className="spin" size={14} /> : <Globe size={14} />}
                Publicar com Tailscale HTTPS
              </Button>
              {tailscale.actionUrl ? (
                <Button type="button" variant="outline" size="sm" onClick={() => openTailscaleExternal(tailscale.actionUrl!)}>
                  <ExternalLink size={14} />Abrir painel do Tailscale
                </Button>
              ) : null}
            </div>
          </>
        )}

        {tailscale?.error ? <p className="muted discover-error" role="alert">{tailscale.error}</p> : null}

        {tailscale?.operatorHint ? (
          <div className="remote-urls">
            <span className="muted">Execute uma única vez no terminal para liberar o botão no Linux:</span>
            <div className="remote-code-row">
              <code className="settings-path">{tailscale.operatorHint}</code>
              <Button type="button" variant="outline" size="icon-sm" aria-label="Copiar comando de permissão" onClick={() => copyText("operator", tailscale.operatorHint!)}>
                {copied === "operator" ? <Check size={15} /> : <Copy size={15} />}
              </Button>
            </div>
          </div>
        ) : null}

        <details className="remote-manual">
          <summary className="muted">Endereços locais e comando manual</summary>
          <div className="remote-urls">
            <div className="remote-code-row">
              <code className="settings-path">{state.tailscaleCommand}</code>
              <Button type="button" variant="outline" size="icon-sm" aria-label="Copiar comando Tailscale" onClick={() => copyText("tailscale", state.tailscaleCommand)}>
                {copied === "tailscale" ? <Check size={15} /> : <Copy size={15} />}
              </Button>
            </div>
            {state.urls.map((url) => (
              <div key={url} className="remote-code-row">
                <code className="settings-path">{url}</code>
                <Button type="button" variant="outline" size="icon-sm" aria-label={`Copiar ${url}`} onClick={() => copyText(url, url)}>
                  {copied === url ? <Check size={15} /> : <Copy size={15} />}
                </Button>
              </div>
            ))}
          </div>
        </details>
      </div>
    ) : null}
  </form>
}

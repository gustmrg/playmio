import { useState } from "react"
import { Dialog } from "@base-ui/react/dialog"
import { FolderOpen, Loader2, RefreshCw, Settings2, Smartphone, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { IndexerSettings } from "@/components/IndexerSettings"
import { RemoteAccessSettings } from "@/components/RemoteAccessSettings"
import { UpdateSettings } from "@/components/UpdateSettings"
import type { AppMode } from "@/api"
import type { DiscoverSettings, DiscoverTest } from "@/library"

export type SettingsSection = "storage" | "remote" | "indexer" | "updates"

export function SettingsDialog({ open, onOpenChange, appMode, saveFolder, loaded, onChooseSaveFolder, section, onSectionChange, discover, canEditIndexer, onSaveDiscover, onTestDiscover }: {
  appMode: AppMode
  section: SettingsSection
  onSectionChange: (section: SettingsSection) => void
  discover: DiscoverSettings
  canEditIndexer: boolean
  onSaveDiscover: (settings: DiscoverSettings) => Promise<void> | void
  onTestDiscover: (settings: DiscoverSettings) => Promise<DiscoverTest>
  open: boolean
  onOpenChange: (open: boolean) => void
  saveFolder: string
  loaded: boolean
  onChooseSaveFolder: () => Promise<string | null>
}) {
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState("")
  const remote = appMode === "remote"
  const activeSection: SettingsSection = remote && section !== "indexer" && section !== "storage" ? "indexer" : section
  const choose = async () => {
    setChoosing(true)
    setError("")
    try { await onChooseSaveFolder() }
    catch (error) { setError(error instanceof Error ? error.message : "Não foi possível usar esta pasta.") }
    finally { setChoosing(false) }
  }

  return <Dialog.Root open={open} onOpenChange={onOpenChange}>
    <Dialog.Portal>
      <Dialog.Backdrop className="settings-backdrop" />
      <Dialog.Popup className="settings-dialog">
        <div className="settings-heading"><Dialog.Title>Configurações</Dialog.Title><Dialog.Close render={<Button variant="ghost" size="icon" aria-label="Fechar configurações" />}><X /></Dialog.Close></div>
        <Dialog.Description className="muted">{remote ? "Configure o indexador de torrents e consulte onde o servidor salva as músicas baixadas." : "Gerencie o armazenamento das músicas, o acesso remoto pelo celular, seu indexador e as atualizações do Playmio."}</Dialog.Description>
        <div className="settings-layout">
          <nav className="settings-nav" aria-label="Seções das configurações">
            {remote ? <>
              <Button variant="ghost" className={activeSection === "indexer" ? "active" : ""} aria-current={activeSection === "indexer" ? "page" : undefined} aria-controls="settings-indexer" onClick={() => onSectionChange("indexer")}><Settings2 size={16} />Indexador</Button>
              <Button variant="ghost" className={activeSection === "storage" ? "active" : ""} aria-current={activeSection === "storage" ? "page" : undefined} aria-controls="settings-storage" onClick={() => onSectionChange("storage")}><FolderOpen size={16} />Armazenamento</Button>
            </> : <>
              <Button variant="ghost" className={activeSection === "storage" ? "active" : ""} aria-current={activeSection === "storage" ? "page" : undefined} aria-controls="settings-storage" onClick={() => onSectionChange("storage")}><FolderOpen size={16} />Armazenamento</Button>
              <Button variant="ghost" className={activeSection === "remote" ? "active" : ""} aria-current={activeSection === "remote" ? "page" : undefined} aria-controls="settings-remote" onClick={() => onSectionChange("remote")}><Smartphone size={16} />Acesso remoto</Button>
              <Button variant="ghost" className={activeSection === "indexer" ? "active" : ""} aria-current={activeSection === "indexer" ? "page" : undefined} aria-controls="settings-indexer" onClick={() => onSectionChange("indexer")}><Settings2 size={16} />Indexador</Button>
              <Button variant="ghost" className={activeSection === "updates" ? "active" : ""} aria-current={activeSection === "updates" ? "page" : undefined} aria-controls="settings-updates" onClick={() => onSectionChange("updates")}><RefreshCw size={16} />Atualizações</Button>
            </>}
          </nav>
          <div className="settings-panels">
        <section id="settings-storage" hidden={activeSection !== "storage"} className="settings-section" aria-labelledby="storage-heading">
          <h2 id="storage-heading"><FolderOpen size={18} />Armazenamento</h2>
          <div className="save-folder"><span>Pasta das músicas salvas</span><code className="settings-path">{saveFolder || (window.desktop ? "Carregando…" : "Disponível no aplicativo desktop")}</code></div>
          {remote ? <p className="muted">No servidor headless, a pasta de salvamento é controlada pela variável <code>PLAYMIO_SAVE_DIR</code> (padrão <code>/data/downloads</code>).</p> : <>
            <p className="muted">A alteração vale para novos downloads. As músicas já salvas ou importadas continuam nas pastas originais.</p>
            <Button variant="outline" disabled={!window.desktop || !loaded || choosing} onClick={() => void choose()}>{choosing ? <Loader2 className="spin" size={16} /> : <FolderOpen size={16} />}Escolher pasta</Button>
            {error ? <p className="discover-error" role="alert">{error}</p> : null}
            <p className="muted">A pasta escolhida é salva automaticamente neste computador.</p>
          </>}
        </section>
        {!remote ? <section id="settings-remote" hidden={activeSection !== "remote"} className="settings-section" aria-labelledby="remote-heading">
          <h2 id="remote-heading"><Smartphone size={18} />Acesso remoto</h2>
          <RemoteAccessSettings />
        </section> : null}
        <section id="settings-indexer" hidden={activeSection !== "indexer"} className="settings-section" aria-labelledby="indexer-heading">
          <h2 id="indexer-heading"><Settings2 size={18} />Indexador de torrents</h2>
          {loaded ? <IndexerSettings settings={discover} onSave={onSaveDiscover} onTest={onTestDiscover} loaded={loaded} enabled={canEditIndexer} /> : <p className="muted">Carregando configurações…</p>}
        </section>
        {!remote ? <section id="settings-updates" hidden={activeSection !== "updates"} className="settings-section" aria-labelledby="updates-heading">
          <h2 id="updates-heading"><RefreshCw size={18} />Atualizações</h2>
          <UpdateSettings />
        </section> : null}
          </div>
        </div>
        <div className="settings-footer"><Dialog.Close render={<Button />}>Concluir</Dialog.Close></div>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>
}

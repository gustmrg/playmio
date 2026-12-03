import { useState } from "react"
import { Plus, X } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  busy: boolean
  onSubmit: (text: string, name: string) => Promise<boolean>
}

type LinkField = { id: string; value: string }

const newField = (value = ""): LinkField => ({ id: crypto.randomUUID(), value })

export function YoutubeImportSheet({ open, onOpenChange, busy, onSubmit }: Props) {
  const [links, setLinks] = useState<LinkField[]>(() => [newField()])
  const [name, setName] = useState("")
  const filled = links.map((link) => link.value.trim()).filter(Boolean)

  // yt-dlp can take a while, so the sheet closes right away and the import
  // continues in the background. Fields are kept on failure so reopening the
  // sheet lets the user fix and retry.
  const submit = async () => {
    if (!filled.length) return
    onOpenChange(false)
    if (await onSubmit(filled.join("\n"), name)) {
      setLinks([newField()])
      setName("")
    }
  }

  const update = (id: string, value: string) => setLinks((current) => current.map((link) => link.id === id ? { ...link, value } : link))
  const remove = (id: string) => setLinks((current) => current.length > 1 ? current.filter((link) => link.id !== id) : [newField()])

  // Pasting several links at once spreads them across separate fields.
  const paste = (id: string, text: string) => {
    const pasted = text.split(/[\s;]+/).filter(Boolean)
    if (pasted.length < 2) return false
    setLinks((current) => {
      const index = current.findIndex((link) => link.id === id)
      const replaced = current[index].value.trim() ? [current[index]] : []
      return [...current.slice(0, index), ...replaced, ...pasted.map((value) => newField(value)), ...current.slice(index + 1)]
    })
    return true
  }

  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent className="local-sheet">
      <SheetHeader>
        <SheetTitle>Adicionar do YouTube</SheetTitle>
        <SheetDescription>Adicione links de vídeos, playlists ou transmissões ao vivo do YouTube. O yt-dlp lê os metadados; nenhum vídeo é baixado e o áudio é transmitido na hora da reprodução.</SheetDescription>
      </SheetHeader>
      {open ? <form className="playlist-form" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <label>
          Nome da playlist (opcional)
          <Input maxLength={120} value={name} onChange={(event) => setName(event.target.value)} placeholder="Deixe em branco para não criar playlist" />
        </label>
        <fieldset className="youtube-links">
          <legend>Links</legend>
          <div className="youtube-link-list">
            {links.map((link, index) => <div key={link.id} className="youtube-link-row">
              <Input
                inputMode="url"
                value={link.value}
                aria-label={`Link ${index + 1}`}
                autoFocus={index === links.length - 1 && !link.value}
                placeholder="https://www.youtube.com/watch?v=…"
                onChange={(event) => update(link.id, event.target.value)}
                onPaste={(event) => { if (paste(link.id, event.clipboardData.getData("text"))) event.preventDefault() }}
              />
              <Button type="button" variant="ghost" size="icon" aria-label={`Remover link ${index + 1}`} disabled={links.length === 1 && !link.value} onClick={() => remove(link.id)}><X /></Button>
            </div>)}
          </div>
          <Button type="button" variant="outline" className="youtube-add-link" onClick={() => setLinks((current) => [...current, newField()])}><Plus />Adicionar link</Button>
        </fieldset>
        <p className="muted">Requer o yt-dlp instalado no sistema. Transmissões ao vivo também precisam do ffmpeg.</p>
        <div className="sheet-actions">
          <Button type="submit" disabled={busy || !filled.length}>Adicionar{filled.length > 1 ? ` ${filled.length} links` : ""}</Button>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>Cancelar</Button>
        </div>
      </form> : null}
    </SheetContent>
  </Sheet>
}

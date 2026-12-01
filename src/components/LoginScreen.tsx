import { useState, type FormEvent } from "react"
import { Lock } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { loginRemote } from "@/api"

type Props = {
  onAuthenticated: () => void
}

export function LoginScreen({ onAuthenticated }: Props) {
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!password || busy) return
    setBusy(true)
    setError("")
    try {
      await loginRemote(password)
      onAuthenticated()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Não foi possível entrar.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="login-screen">
      <form className="login-card" onSubmit={(event) => void submit(event)}>
        <div className="login-brand">
          <img className="brand-icon" src="./icon.png" alt="" draggable={false} />
          <h1>Playmio</h1>
        </div>
        <p className="login-subtitle">Digite a senha do servidor para acessar sua biblioteca.</p>
        <label className="login-field">
          <Lock size={16} />
          <Input
            type="password"
            aria-label="Senha do servidor"
            placeholder="Senha"
            autoComplete="current-password"
            autoFocus
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {error ? <p className="login-error" role="alert">{error}</p> : null}
        <Button type="submit" disabled={!password || busy}>
          {busy ? "Entrando…" : "Entrar"}
        </Button>
      </form>
    </div>
  )
}

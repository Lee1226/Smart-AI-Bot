import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'

type ToastType = 'success' | 'error' | 'info'
type ToastItem = { id: number; type: ToastType; message: string }
type ToastInput = { type: ToastType; message: string }
type ToastContextValue = { notify: (toast: ToastInput) => void }

const ToastContext = createContext<ToastContextValue | null>(null)

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([])
  const nextId = useRef(0)

  const dismiss = useCallback((id: number) => {
    setItems(current => current.filter(item => item.id !== id))
  }, [])

  const notify = useCallback(({ type, message }: ToastInput) => {
    const id = ++nextId.current
    setItems(current => [...current, { id, type, message }].slice(-4))
    window.setTimeout(() => dismiss(id), type === 'error' ? 6000 : 3500)
  }, [dismiss])

  return (
    <ToastContext.Provider value={{ notify }}>
      {children}
      <div aria-live="polite" aria-atomic="false" className="pointer-events-none fixed bottom-5 right-5 z-[100] flex w-[min( calc(100vw-2.5rem), 380px)] flex-col gap-2">
        {items.map(item => (
          <div key={item.id} role={item.type === 'error' ? 'alert' : 'status'}
            className={`pointer-events-auto flex items-start gap-3 rounded-xl border bg-white px-4 py-3 text-sm shadow-lg shadow-slate-900/10 animate-in ${item.type === 'success' ? 'border-emerald-200 text-slate-700' : item.type === 'error' ? 'border-rose-200 text-slate-700' : 'border-slate-200 text-slate-700'}`}>
            <span aria-hidden="true" className={`mt-0.5 text-base font-semibold ${item.type === 'success' ? 'text-emerald-600' : item.type === 'error' ? 'text-rose-600' : 'text-blue-600'}`}>
              {item.type === 'success' ? '✓' : item.type === 'error' ? '!' : 'i'}
            </span>
            <span className="min-w-0 flex-1 break-words">{item.message}</span>
            <button type="button" onClick={() => dismiss(item.id)} aria-label="关闭通知" className="shrink-0 text-slate-400 hover:text-slate-700">×</button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const context = useContext(ToastContext)
  if (!context) throw new Error('useToast must be used within ToastProvider')
  return context
}

import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useApp, type ToastTone } from '../../context/AppContext';

function ToastIcon({ tone }: { tone: ToastTone }) {
  switch (tone) {
    case 'ok':
      return <CheckCircle2 size={14} />;
    case 'warn':
      return <AlertTriangle size={14} />;
    case 'danger':
      return <XCircle size={14} />;
    case 'info':
    default:
      return <Info size={14} />;
  }
}

export function ToastHost() {
  const { toasts, dismissToast } = useApp();
  if (toasts.length === 0) return null;

  return (
    <div className="mm-toast-host" aria-live="polite" role="status">
      {toasts.map((toast) => (
        <div key={toast.id} className={`mm-toast mm-toast-${toast.tone}`}>
          <ToastIcon tone={toast.tone} />
          <span>{toast.text}</span>
          <button
            type="button"
            className="mm-toast-close"
            aria-label="关闭通知"
            onClick={() => dismissToast(toast.id)}
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

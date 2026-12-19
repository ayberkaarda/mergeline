import { useState } from 'react';
import { dismissUpdate, installUpdate, useUpdateAvailable } from '../pwa';
import { describeError } from '../storeContext';

/** Offers a new app version; never reloads on its own. */
export function UpdateBanner() {
  const available = useUpdateAvailable();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!available) return null;

  const update = async () => {
    setBusy(true);
    setError(null);
    try {
      await installUpdate();
    } catch (e) {
      setError(`Not updated, unsaved changes remain: ${describeError(e)}`);
      setBusy(false);
    }
  };

  return (
    <div className="update-banner" role="status">
      <span className="update-banner__text">A new version of Mergeline is available.</span>
      <button
        type="button"
        className="button button--primary"
        disabled={busy}
        onClick={() => void update()}
      >
        Update
      </button>
      <button type="button" className="button button--quiet" onClick={dismissUpdate}>
        Later
      </button>
      {error && (
        <span className="update-banner__error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}

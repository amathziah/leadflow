import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { api } from '@/shared/api';
import type { IcpCriterion, IcpProfileData } from '@/shared/api';
import { ICP_QUERY } from '@/app/routes';
import TargetingRules from '@/features/icp/components/TargetingRules';
import OfferForm from '@/features/icp/components/OfferForm';
import '@/features/icp/icp.css';

type Tab = 'target' | 'offer';

/**
 * ICP Studio. The ideal customer profile is only what the customer says it
 * is: their own rules, written in their words. LeadFlow ships no default
 * industries, countries, roles or headcount range. ?tab=offer opens the offer.
 */
export default function IcpSettingsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab: Tab = searchParams.get(ICP_QUERY.tab) === 'offer' ? 'offer' : 'target';
  const setTab = (next: Tab) => setSearchParams(next === 'target' ? {} : { [ICP_QUERY.tab]: next }, { replace: true });

  const [icp, setIcp] = useState<IcpProfileData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rules, setRules] = useState<IcpCriterion[]>([]);
  const [configured, setConfigured] = useState(false);
  const [customFields, setCustomFields] = useState<string[]>([]);
  const [offerSet, setOfferSet] = useState<boolean | null>(null);

  const load = async () => {
    const res = await api.fetchIcp();
    setIcp(res.active);
    setRules(res.rules ?? []);
    setConfigured(Boolean(res.configured));
    setCustomFields(res.customFields ?? []);
  };

  useEffect(() => {
    load()
      .catch((error) => setLoadError(error instanceof Error ? error.message : 'Unable to load the ICP profile.'))
      .finally(() => setLoading(false));
    api.fetchSellerProfile().then((p) => setOfferSet(Boolean(p))).catch(() => setOfferSet(null));
  }, []);

  if (loading || !icp) {
    return (
      <div className="li-state route-state" role={loadError ? 'alert' : 'status'}>
        <span className="li-state-icon">{loading ? <RefreshCw size={19} className="animate-spin" /> : <AlertCircle size={19} />}</span>
        <strong>{loading ? 'Loading your ideal customer…' : 'Could not load ICP Studio'}</strong>
        {!loading && <p>{loadError || 'No active profile is available.'}</p>}
      </div>
    );
  }

  return (
    <div className="ic-page">
      <header className="ic-toolbar">
        <h1>ICP Studio</h1>
        <p>Your ideal customer profile: who you sell to and what you sell. LeadFlow has no built-in targets: leads are qualified, scored and written to only from what you set here.</p>
      </header>

      <nav className="lf-filters ic-tabs" aria-label="ICP Studio sections">
        <button type="button" className={`lf-filter${tab === 'target' ? ' is-active' : ''}`} aria-pressed={tab === 'target'} onClick={() => setTab('target')}>
          Who to target<span>{configured ? rules.length : 'not set'}</span>
        </button>
        <button type="button" className={`lf-filter${tab === 'offer' ? ' is-active' : ''}`} aria-pressed={tab === 'offer'} onClick={() => setTab('offer')}>
          What you sell<span>{offerSet === null ? '…' : offerSet ? 'set' : 'not set'}</span>
        </button>
      </nav>

      {tab === 'target' ? (
        <TargetingRules
          icpId={icp.id}
          initial={rules}
          configured={configured}
          customFields={customFields}
          version={icp.rulesVersion ?? 1}
          cutoff={icp.parkBelowScore ?? 0}
          onSaved={() => { void load(); }}
        />
      ) : (
        <OfferForm onConfiguredChange={setOfferSet} />
      )}
    </div>
  );
}

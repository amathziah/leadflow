import { useEffect, useState } from 'react';
import { api } from '../services/api';
import type { IcpCriterion, IcpProfileData } from '../services/api';
import IcpCriteriaPanel from '../components/IcpCriteriaPanel';
import SellerProfilePanel from '../components/SellerProfilePanel';
import PageHeader from '../components/ui/PageHeader';
import { AlertCircle, RefreshCw, Target } from 'lucide-react';

/**
 * ICP Studio. The ideal customer profile is only what the customer says it
 * is: their own rules, written in their words. LeadFlow ships no default
 * industries, countries, roles or headcount range.
 */
export default function IcpSettingsPage() {
  const [icp, setIcp] = useState<IcpProfileData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rules, setRules] = useState<IcpCriterion[]>([]);
  const [configured, setConfigured] = useState(false);
  const [customFields, setCustomFields] = useState<string[]>([]);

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
  }, []);

  if (loading || !icp) {
    return (
      <div className={`icp-loading-state ${loadError ? 'error' : ''}`} role={loadError ? 'alert' : 'status'} aria-live="polite">
        {loading ? <RefreshCw size={20} className="animate-spin" /> : <AlertCircle size={20} />}
        <span>{loading ? 'Loading ICP profile…' : loadError || 'No active ICP profile is available.'}</span>
      </div>
    );
  }

  return (
    <div className="icp-manager-page">
      <PageHeader
        eyebrow={<><span className="icp-status-dot" />{configured ? `${rules.length} rule${rules.length === 1 ? '' : 's'} active` : 'Not set up yet'}</>}
        title="Ideal Customer Profile"
        description="Who your business wants to sell to, in your own words. LeadFlow has no built-in targets: leads are qualified and scored only against the rules you save here."
        icon={Target}
      />

      <IcpCriteriaPanel
        icpId={icp.id}
        initial={rules}
        configured={configured}
        customFields={customFields}
        onSaved={() => { void load(); }}
      />

      <SellerProfilePanel />
    </div>
  );
}

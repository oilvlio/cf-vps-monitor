import React, { useEffect, useMemo } from 'react';
import { Flex, Text, Box } from '@radix-ui/themes';
import { AlertTriangle, Globe2, RadioTower, Signal, UploadCloud } from 'lucide-react';
import { useLiveData } from '../contexts/LiveDataContext';
import { ClientInfo, LiveDataMap } from '../types';
import { getNodeStatsSummary } from '../utils/monitorView';
import {
  buildDashboardStatusCards,
  defaultStatusCardVisibility,
  StatusCardKey,
} from '../utils/dashboardStatus';
import { getNodeDisplayRecord, getNodeLastReportTime, getNodeStatus } from '../utils/nodeMetrics';
import { notifyPublicDataReady } from '../utils/publicDataEvents';

const NodeCard = React.lazy(() => import('../components/NodeCard'));
const NodeDisplay = React.lazy(() => import('../components/NodeDisplay'));

/* ========== Status Card Visibility (persisted in localStorage) ========== */
type StatusCardsVisibility = Record<StatusCardKey, boolean>;

const fallbackVisibility: StatusCardsVisibility = { ...defaultStatusCardVisibility };

export const nodeCardGridTemplateColumns = 'repeat(4, minmax(0, 1fr))';
export const mobileNodeCardGridTemplateColumns = '1fr';

const nodeCardGridStyle = {
  '--node-card-grid-template-columns': nodeCardGridTemplateColumns,
  '--node-card-grid-template-columns-mobile': mobileNodeCardGridTemplateColumns,
} as React.CSSProperties;

const statusIconByKey: Record<StatusCardKey, React.ReactNode> = {
  currentOnline: <RadioTower size={18} />,
  regionOverview: <Globe2 size={18} />,
  trafficOverview: <UploadCloud size={18} />,
  networkSpeed: <Signal size={18} />,
};

function mergeLiveClientMetadata(clients: ClientInfo[], liveClients: LiveDataMap['clients'] = []): ClientInfo[] {
  const liveByUuid = new Map((liveClients || []).map((client) => [client.uuid, client]));
  return clients.map((client) => {
    const liveClient = liveByUuid.get(client.uuid);
    return liveClient?.region && !client.region ? { ...client, region: liveClient.region } : client;
  });
}

/* ========== Top Card ========== */
export function TopCard({
  title,
  value,
  detail,
  icon,
  oneLine,
  inlineValues,
  className = '',
}: {
  title: string;
  value: string;
  detail: string;
  icon: React.ReactNode;
  oneLine?: boolean;
  inlineValues?: string[];
  className?: string;
}) {
  const hasInlineValues = Boolean(inlineValues?.length);

  return (
    <Box className={`monitor-stat-card lp-stat-card${hasInlineValues ? ' has-inline-values' : ''}${className ? ` ${className}` : ''}`}>
      <Flex className="monitor-stat-card-inner lp-stat-inner" align="center" gap="2">
        <span className="monitor-stat-icon lp-stat-icon" aria-hidden="true">{icon}</span>
        <Box className="monitor-stat-copy lp-stat-copy">
          <Flex className="monitor-stat-heading-row lp-stat-heading" align="center" gap="2">
            <Text className="monitor-stat-title lp-stat-title" size="2">{title}</Text>
            {inlineValues ? (
              <span className="monitor-stat-inline-values lp-stat-inline-values">
                {inlineValues.map((item) => (
                  <span
                    key={item}
                    className={`monitor-stat-inline-value lp-stat-inline-value${item.startsWith('↑') ? ' is-up' : item.startsWith('↓') ? ' is-down' : ''}`}
                  >
                    {item}
                  </span>
                ))}
              </span>
            ) : (
              <Text className="monitor-stat-value lp-stat-value" size="5" weight="bold">
                {value}
              </Text>
            )}
          </Flex>
          {!oneLine && <Text className="monitor-stat-detail lp-stat-detail" size="1">{detail}</Text>}
        </Box>
      </Flex>
    </Box>
  );
}

export function ApiUnavailableNotice({ error }: { error: string }) {
  const showDetail = import.meta.env.DEV;
  return (
    <section className="monitor-api-alert" role="alert" aria-live="polite">
      <Flex align="start" gap="3">
        <span className="monitor-api-alert-icon" aria-hidden="true">
          <AlertTriangle size={18} />
        </span>
        <Box>
          <Text size="3" weight="bold" as="p">无法连接 Worker API</Text>
          <Text size="2" color="gray" as="p">
            请检查 Worker 是否已部署、Supabase Data API/RPC 是否已配置，以及本地开发时 Vite 是否正确代理到 Worker。
          </Text>
          {showDetail && (
            <Text size="1" color="gray" as="p" style={{ marginTop: 6, fontFamily: 'var(--font-mono, monospace)' }}>
              {error}
            </Text>
          )}
        </Box>
      </Flex>
    </section>
  );
}

export default function Index() {
  const { liveData, error, snapshotReady, clientMetadata: clients } = useLiveData();
  const clientsLoading = clients === undefined && !error;
  const clientsError = clients === undefined ? error : null;
  // The public view always keeps offline nodes last, including older saved preferences.
  const offlinePosition = 'last';

  useEffect(() => {
    if (clients !== undefined) notifyPublicDataReady();
  }, [clients]);

  // Normalize live data for the LiveDataMap type
  const liveMap: LiveDataMap = useMemo(() => {
    if (!liveData) return { online: [], data: {}, last_known: {}, statusReady: false };
    return {
      online: liveData.online || [],
      data: liveData.data || {},
      clients: liveData.clients || [],
      last_known: liveData.last_known || {},
      statusReady: snapshotReady,
    };
  }, [liveData, snapshotReady]);


  const displayClients = mergeLiveClientMetadata(clients || [], liveMap.clients);

  const stats = useMemo(() => {
    return getNodeStatsSummary(displayClients, liveMap);
  }, [displayClients, liveMap]);

  const apiError = !clientsLoading ? (clientsError || error) : null;

  const statusCards = buildDashboardStatusCards(stats);

  const renderGrid = (nodes: ClientInfo[], ld: LiveDataMap) => (
    <Box className="node-card-grid lp-node-grid" style={nodeCardGridStyle}>
      {nodes.map(client => (
        <NodeCard
          key={client.uuid}
          client={client}
          live={getNodeDisplayRecord(client.uuid, ld)}
          online={ld.online.includes(client.uuid)}
          status={getNodeStatus(client.uuid, ld)}
          lastReportTime={getNodeLastReportTime(client.uuid, ld)}
        />
      ))}
    </Box>
  );

  return (
    <div className="monitor-dashboard-page lp-dashboard-page">
      <section className="monitor-dashboard-hero monitor-dashboard-compact lp-dashboard-hero">
        <div className="monitor-stat-grid lp-stat-grid">
          {statusCards.filter(card => fallbackVisibility[card.key]).map(card => (
            <TopCard
              key={card.key}
              title={card.title}
              value={snapshotReady && clients !== undefined ? card.value : '—'}
              detail={card.detail}
              icon={statusIconByKey[card.key]}
              oneLine={card.oneLine}
              inlineValues={snapshotReady && clients !== undefined ? card.inlineValues : undefined}
              className={card.key === 'currentOnline' ? 'is-centered' : ''}
            />
          ))}
        </div>
      </section>
    

      {apiError && <ApiUnavailableNotice error={apiError} />}

      <React.Suspense fallback={null}>
        <NodeDisplay
          nodes={displayClients}
          liveData={liveMap}
          loading={clients === undefined && clientsLoading}
          dataAvailable={clients !== undefined}
          gridRenderer={renderGrid}
          offlinePosition={offlinePosition}
        />
      </React.Suspense>
    </div>
  );
}

import { useEffect, useState } from 'react';

import {
  SidebarProvider,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  useToast
} from '@polygonlabs/design-system';

import type { ActivityItem, Holding } from '../indexer';
import type { Page } from './AppSidebar.js';
import type { Vault } from './earn.js';
import type { Position } from './markets.js';
import type { PromptGroup } from './PromptsDrawer.js';
import type { Session } from './signin.js';
import type { AgentContext } from './types.js';

import { useCopy } from '../hooks/useCopy.js';
import { useLoad } from '../hooks/useLoad.js';
import { fetchActivity, fetchHoldings } from '../indexer';
import { shortAddr, usd } from '../utils/format.js';
import { predictionsTotal } from '../utils/groupPositions.js';
import { sum } from '../utils/holdings.js';
import { totalBalance as sumBalance } from '../utils/totalBalance.js';
import { vaultAssets } from '../utils/yieldTotals.js';
import { rememberedEmail } from './account.js';
import { AppSidebar } from './AppSidebar.js';
import { fetchCards } from './cards-api.js';
import { wantsCardsView } from './cards.js';
import { CardsPanel } from './CardsPanel.js';
import { ConnectedAgents } from './ConnectedAgents.js';
import { fetchPolygonRates, fetchVaultBalances, fetchVaults } from './earn.js';
import { fetchPositions, fetchPredictionCash } from './markets.js';
import { AddMoneyModal } from './modals/AddMoneyModal.js';
import { DepositModal } from './modals/DepositModal.js';
import { ReceiveModal } from './modals/ReceiveModal.js';
import { WithdrawModal } from './modals/WithdrawModal.js';
import { ProfileMenu } from './ProfileMenu.js';
import { PromptsDrawer } from './PromptsDrawer.js';
import { signOut } from './signin.js';
import { ActivityTab } from './tabs/ActivityTab.js';
import { MarketsTab } from './tabs/MarketsTab.js';
import { OverviewTab } from './tabs/OverviewTab.js';
import { SettingsTab } from './tabs/SettingsTab.js';
import { WalletTab } from './tabs/WalletTab.js';
import { YieldTab } from './tabs/YieldTab.js';
import { TopBar } from './TopBar.js';
import { WalletNotice } from './WalletNotice.js';

type OverviewSection = 'tokens' | 'history' | 'cards' | 'agents';

function isOverviewSection(v: unknown): v is OverviewSection {
  return v === 'tokens' || v === 'history' || v === 'cards' || v === 'agents';
}

type ModalState =
  | { kind: 'add' }
  | { kind: 'withdraw' }
  | { kind: 'receive' }
  | { kind: 'deposit'; vault: Vault };

export function Dashboard({
  walletAddress,
  chainId,
  polymarketAddress,
  initialFundOpen,
  fundAmount,
  session,
  owned,
  onSignIn
}: {
  walletAddress: string;
  chainId: number;
  polymarketAddress?: string;
  initialFundOpen: boolean;
  fundAmount?: string;
  // The owner signed in on this site, if anyone.
  session: Session | null;
  // Whether that sign-in is for this wallet; if not, it's shown view-only.
  owned: boolean;
  onSignIn: () => void;
}) {
  const [page, setPage] = useState<Page>('overview');
  const [section, setSection] = useState<OverviewSection>(() =>
    wantsCardsView(window.location.search) ? 'cards' : 'tokens'
  );
  const [modal, setModal] = useState<ModalState | null>(initialFundOpen ? { kind: 'add' } : null);
  const [promptsOpen, setPromptsOpen] = useState(false);
  const [promptGroup, setPromptGroup] = useState<PromptGroup>('wallet');
  const [copied, copy] = useCopy();
  const toast = useToast();
  const owner = owned ? session : null;
  const [email] = useState(() => owner?.email ?? rememberedEmail(walletAddress));
  const leave = () => void signOut().then(() => window.location.assign('/'));

  const holdings = useLoad<Holding[]>(
    () => fetchHoldings(walletAddress, chainId),
    [walletAddress, chainId]
  );
  const activity = useLoad<ActivityItem[]>(
    () => fetchActivity(walletAddress, chainId),
    [walletAddress, chainId]
  );
  const positions = useLoad<Position[]>(
    polymarketAddress ? () => fetchPositions(polymarketAddress) : null,
    [polymarketAddress]
  );
  const predictionCash = useLoad<number>(
    polymarketAddress ? () => fetchPredictionCash(polymarketAddress) : null,
    [polymarketAddress]
  );
  // Only the owner can save cards; a deployment without card support answers 'unavailable'.
  const cards = useLoad(owner ? fetchCards : null, [owner?.wallet]);
  const cardsUnavailable = cards.data?.state === 'unavailable';
  const showCards = !!owner && !cardsUnavailable;
  const vaults = useLoad<Vault[]>(fetchVaults, []);
  const vaultList = vaults.data;
  const vaultBalances = useLoad<Record<string, number>>(
    vaultList ? () => fetchVaultBalances(walletAddress, vaultList) : null,
    [walletAddress, vaults.data]
  );
  const polygonRates = useLoad<Record<string, number>>(fetchPolygonRates, []);
  const vaultsValue = vaultAssets(vaultBalances.data)?.total ?? null;

  useEffect(() => {
    if (copied)
      toast.add({ title: 'Copied. Paste it into your agent.', type: 'success', timeout: 2200 });
  }, [copied]);

  const ctx: AgentContext = { copied, copy };
  const positionsValue = positions.data
    ? predictionsTotal({ positions: positions.data, cash: predictionCash.data })
    : null;
  // Everything the wallet holds, as on Overview: Polygon, predictions, Katana vaults.
  const totalBalance = sumBalance({
    spend: sum(holdings.data, 'spend'),
    earn: sum(holdings.data, 'earn'),
    predictions: positionsValue,
    predictionsSettled: !positions.loading && !predictionCash.loading,
    vaults: vaultsValue,
    vaultsSettled: !!(vaults.error || vaultBalances.error || vaultBalances.data)
  });
  // What the earning money makes, weighted by how much sits in each place.
  const earningApy = (() => {
    const rates = polygonRates.data;
    if (!holdings.data || !rates) return null;
    const parts: [number, number | undefined][] = [
      ...holdings.data
        .filter((h) => h.kind === 'earn')
        .map((h): [number, number | undefined] => [h.usd, rates[h.address]]),
      ...(vaults.data ?? []).map((v): [number, number | undefined] => [
        vaultBalances.data?.[v.address] ?? 0,
        v.apy
      ])
    ];
    const priced = parts.filter(([u, apy]) => u > 0 && apy !== undefined) as [number, number][];
    const total = priced.reduce((t, [u]) => t + u, 0);
    return total > 0 ? priced.reduce((t, [u, apy]) => t + u * apy, 0) / total : null;
  })();
  // Only the signed-in owner is given an address to send money to.
  const openAdd = () => (owner ? setModal({ kind: 'add' }) : onSignIn());
  const openWithdraw = () => setModal({ kind: 'withdraw' });
  const openReceive = () => (owner ? setModal({ kind: 'receive' }) : onSignIn());
  const openPrompts = (group: PromptGroup) => {
    setPromptGroup(group);
    setPromptsOpen(true);
  };

  return (
    <SidebarProvider className="[--sidebar-width:15rem]! h-[100dvh] flex-col overflow-hidden bg-background-primary text-primary">
      <TopBar
        profile={
          <ProfileMenu
            label={email ?? (owner ? 'Your wallet' : shortAddr(walletAddress))}
            balance={holdings.error ? '–' : totalBalance === null ? '…' : usd(totalBalance)}
            onSettings={() => setPage('settings')}
            onSignOut={owner ? leave : undefined}
          />
        }
      />
      <div className="flex min-h-0 flex-1">
        <AppSidebar page={page} onNavigate={setPage} />
        <main className="min-w-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-200 flex-col gap-8 px-4 pb-12 pt-6 md:pt-12 xl:px-0">
            {!owner && (
              <WalletNotice
                address={walletAddress}
                otherSession={session !== null}
                onSignIn={onSignIn}
              />
            )}
            {page === 'overview' && (
              <div className="flex flex-col gap-10">
                <OverviewTab
                  holdings={holdings}
                  totalBalance={totalBalance}
                  positionsValue={positionsValue}
                  vaultsValue={vaultsValue}
                  earningApy={earningApy}
                  go={setPage}
                  onAdd={openAdd}
                  onWithdraw={openWithdraw}
                  onReceive={openReceive}
                  onTryAgent={() => openPrompts('wallet')}
                />
                <div>
                  <Tabs
                    value={
                      (section === 'agents' && !owner) || (section === 'cards' && !showCards)
                        ? 'tokens'
                        : section
                    }
                    onValueChange={(v) => isOverviewSection(v) && setSection(v)}
                  >
                    <TabsList>
                      <TabsTrigger value="tokens">Tokens</TabsTrigger>
                      <TabsTrigger value="history">Activity</TabsTrigger>
                      {showCards && (cards.data || cards.error || section === 'cards') && (
                        <TabsTrigger value="cards">Connected cards</TabsTrigger>
                      )}
                      {owner && <TabsTrigger value="agents">Connected agents</TabsTrigger>}
                    </TabsList>
                    <TabsContent value="tokens" className="flex flex-col gap-8 pt-6">
                      <WalletTab holdings={holdings} />
                    </TabsContent>
                    <TabsContent value="history" className="pt-6">
                      <ActivityTab activity={activity} />
                    </TabsContent>
                    {owner && showCards && (
                      <TabsContent value="cards" className="pt-6">
                        {cards.data?.state === 'ready' ? (
                          <CardsPanel wallet={owner.wallet} />
                        ) : cards.error ? (
                          <span className="text-sm text-destructive">
                            Couldn't load your cards.
                          </span>
                        ) : (
                          <div className="flex flex-col gap-2">
                            <Skeleton className="h-10 w-full rounded-xl" />
                            <Skeleton className="h-10 w-full rounded-xl" />
                          </div>
                        )}
                      </TabsContent>
                    )}
                    {owner && (
                      <TabsContent value="agents" className="pt-6">
                        <ConnectedAgents />
                      </TabsContent>
                    )}
                  </Tabs>
                </div>
              </div>
            )}
            {page === 'markets' && (
              <MarketsTab
                positions={positions}
                cash={predictionCash}
                hasAccount={!!polymarketAddress}
                onOpenPrompts={() => openPrompts('markets')}
              />
            )}
            {page === 'yield' && (
              <YieldTab
                holdings={holdings}
                vaults={vaults}
                vaultBalances={vaultBalances}
                onDeposit={(vault) => setModal({ kind: 'deposit', vault })}
                onOpenPrompts={() => openPrompts('yield')}
              />
            )}
            {page === 'settings' && <SettingsTab address={walletAddress} ctx={ctx} />}
          </div>
        </main>
      </div>

      {modal?.kind === 'add' && (
        <AddMoneyModal
          walletAddress={walletAddress}
          chainId={chainId}
          amount={fundAmount}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'withdraw' && <WithdrawModal ctx={ctx} onClose={() => setModal(null)} />}
      {modal?.kind === 'receive' && (
        <ReceiveModal address={walletAddress} onClose={() => setModal(null)} />
      )}
      {modal?.kind === 'deposit' && (
        <DepositModal
          vault={modal.vault}
          available={
            holdings.data?.find(
              (h) => h.kind === 'spend' && h.symbol.toUpperCase() === modal.vault.symbol
            )?.usd ?? null
          }
          ctx={ctx}
          onClose={() => setModal(null)}
        />
      )}
      <PromptsDrawer
        open={promptsOpen}
        onClose={() => setPromptsOpen(false)}
        initialGroup={promptGroup}
        ctx={ctx}
      />
    </SidebarProvider>
  );
}

"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";

import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

import { MetaAdsAccountsSettings } from "./meta-ads-accounts-settings";
import { MetaCrmDatasetSettings } from "./meta-crm-dataset-settings";
import { MetaCrmFeedbackSettings } from "./meta-crm-feedback-settings";
import { MetaLeadAdsSettings } from "./meta-lead-ads-settings";
import { SettingsPanelHead } from "./settings-panel-head";
import { useAuth } from "@/hooks/use-auth";
import { EmptyState } from "@/components/dashboard/empty-state";

/**
 * One "Meta" section with independently-configured capabilities:
 *   * Lead capture  — Direct Meta Lead Ads (Pages → Instant Forms → Workspace)
 *   * CRM Integration — CRM datasets plus lead-quality feedback to
 *     Meta (workspace "Lead Quality" → Conversions API events).
 *
 * They share the platform Meta app but nothing else; either can be set
 * up, changed, or disconnected without touching the other.
 *
 * DEAD FEATURE — Meta Conversions API UI.
 * Retired and intentionally hidden from the WhatsApp Max Settings interface.
 * Do not expose or re-enable this UI without explicit product approval.
 * Existing implementation is retained for reference in
 * "./meta-conversions-api-settings.tsx" (component, hooks, API routes,
 * backend functions, tables, and tests are all preserved).
 */
export function MetaIntegrationSettings() {
  // Lead Capture stays the default subtab. The retired Conversions API
  // tab is never offered here (see DEAD FEATURE note above).
  // OAuth callback lands back here with ?ads_subtab=ad-accounts (full
  // page load), so the initial tab is derived once — no effect needed.
  const searchParams = useSearchParams();
  const [tab, setTab] = useState(() =>
    searchParams.get("ads_subtab") === "ad-accounts" ? "ad-accounts" : "lead-capture",
  );
  const { accountRole } = useAuth();
  const isOwner = accountRole === "owner";
  return (
    <section className="space-y-5">
      <SettingsPanelHead
        title="Meta"
        description="Connect Meta to LeadFix. Capture leads from Facebook & Instagram Instant Forms, and create CRM datasets for future optimization."
      />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList variant="line">
          <TabsTrigger value="lead-capture">Lead capture</TabsTrigger>
          <TabsTrigger value="crm-integration">CRM Integration</TabsTrigger>
          {isOwner ? <TabsTrigger value="ad-accounts">Ad Accounts</TabsTrigger> : null}
        </TabsList>
        <TabsContent value="lead-capture" className="pt-4">
          <MetaLeadAdsSettings embedded />
        </TabsContent>
        <TabsContent value="crm-integration" className="pt-4">
          <div className="space-y-5">
            <MetaCrmDatasetSettings />
            <MetaCrmFeedbackSettings />
          </div>
        </TabsContent>
        <TabsContent value="ad-accounts" className="pt-4">
          {isOwner ? (
            <MetaAdsAccountsSettings />
          ) : (
            <EmptyState title="Owner only" hint="Only the account owner can manage Meta ad account connections." />
          )}
        </TabsContent>
      </Tabs>
    </section>
  );
}

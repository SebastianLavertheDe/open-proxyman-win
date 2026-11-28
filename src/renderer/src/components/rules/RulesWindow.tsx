import { t as translate } from '../../utils/i18n'
// Tool windows for every rule type: SSL proxying, map local/remote,
// block/allow, no caching, breakpoints, network conditions, DNS override,
// reverse proxy, external proxy, rewrite, redirect, abort and client TLS
// certificates. Every change is patched immediately.
import type {
  Rules
} from '@shared/protocol'
import { useState } from 'react'
import { testRules, type RuleTestResult } from '../../utils/ruleTest'
import { exportRulesConfig, importRulesConfig } from '../../utils/rulesConfig'
import { ModalWindow } from '../ModalWindow'
import './RulesWindow.css'
import { RulesShell } from './RulesShell'

export type RulesTarget =
  | 'all'
  | 'sslProxyingList'
  | 'mapLocal'
  | 'mapRemote'
  | 'blockList'
  | 'allowList'
  | 'noCaching'
  | 'breakpoint'
  | 'networkConditions'
  | 'dnsOverride'
  | 'reverseProxy'
  | 'externalProxy'
  | 'rewrite'
  | 'redirect'
  | 'abort'
  | 'clientTLS'

export interface RulesWindowProps {
  target: RulesTarget
  rules: Rules
  onPatch(patch: Partial<Rules>): void
  onClose(): void
}

const TITLES: Record<RulesTarget, string> = {
  all: 'Rules',
  sslProxyingList: 'SSL Proxying',
  mapLocal: 'Map Local',
  mapRemote: 'Map Remote',
  blockList: 'Block List',
  allowList: 'Allow List',
  noCaching: 'No Caching',
  breakpoint: 'Breakpoints',
  networkConditions: 'Network Conditions',
  dnsOverride: 'DNS Override',
  reverseProxy: 'Reverse Proxy',
  externalProxy: 'External Proxy',
  rewrite: 'Rewrite',
  redirect: 'Redirect',
  abort: 'Abort',
  clientTLS: 'Client TLS Certificates'
}

const WIDTHS: Record<RulesTarget, number> = {
  all: 1060,
  sslProxyingList: 700,
  mapLocal: 1060,
  mapRemote: 780,
  blockList: 640,
  allowList: 640,
  noCaching: 640,
  breakpoint: 800,
  networkConditions: 1050,
  dnsOverride: 640,
  reverseProxy: 900,
  externalProxy: 540,
  rewrite: 980,
  redirect: 760,
  abort: 640,
  clientTLS: 900
}

import { AllRulesView } from './AllRulesView'
import { BlockAllowEditor, MapLocalEditor, MapRemoteEditor, NoCacheEditor } from './MappingEditors'
import { BreakpointEditor, DnsOverrideEditor, ExternalProxyEditor, NetworkConditionsEditor, ReverseProxyEditor } from './NetworkEditors'
import { AbortEditor, ClientTLSEditor, RedirectEditor, RewriteEditor } from './RewriteEditors'
import { SslProxyingEditor } from './SslEditors'
function renderEditor(target: RulesTarget, rules: Rules, patch: (p: Partial<Rules>) => void): React.JSX.Element {
  switch (target) {
    case 'all':
      return <AllRulesView rules={rules} patch={patch} />
    case 'sslProxyingList':
      return <SslProxyingEditor rules={rules} patch={patch} />
    case 'mapLocal':
      return <MapLocalEditor rules={rules} patch={patch} />
    case 'mapRemote':
      return <MapRemoteEditor rules={rules} patch={patch} />
    case 'blockList':
      return <BlockAllowEditor rules={rules} patch={patch} kind="block" />
    case 'allowList':
      return <BlockAllowEditor rules={rules} patch={patch} kind="allow" />
    case 'noCaching':
      return <NoCacheEditor rules={rules} patch={patch} />
    case 'breakpoint':
      return <BreakpointEditor rules={rules} patch={patch} />
    case 'networkConditions':
      return <NetworkConditionsEditor rules={rules} patch={patch} />
    case 'dnsOverride':
      return <DnsOverrideEditor rules={rules} patch={patch} />
    case 'reverseProxy':
      return <ReverseProxyEditor rules={rules} patch={patch} />
    case 'externalProxy':
      return <ExternalProxyEditor rules={rules} patch={patch} />
    case 'rewrite':
      return <RewriteEditor rules={rules} patch={patch} />
    case 'redirect':
      return <RedirectEditor rules={rules} patch={patch} />
    case 'abort':
      return <AbortEditor rules={rules} patch={patch} />
    case 'clientTLS':
      return <ClientTLSEditor rules={rules} patch={patch} />
  }
}

/* ------------------------------------------------------------------ */
/* Rules overview (Proxyman "Rules..." unified table)                  */
/* ------------------------------------------------------------------ */

export function RulesWindow({ target, rules, onPatch, onClose }: RulesWindowProps): React.JSX.Element {
  const [testUrl, setTestUrl] = useState('')
  const [testResult, setTestResult] = useState<RuleTestResult | null>(null)
  const runTest = (): void => {
    setTestResult(testUrl.trim() ? testRules(target, rules, testUrl) : null)
  }
  const doExport = (): void => {
    void exportRulesConfig(target, rules)
  }
  const doImport = (): void => {
    void importRulesConfig(target).then((patch) => {
      if (patch) onPatch(patch)
    })
  }
  return (
    <ModalWindow title={TITLES[target]} width={WIDTHS[target]} onClose={onClose}>
      <RulesShell target={target} title={TITLES[target]} rules={rules} onPatch={onPatch}>{(patch) => <div className="rw-editor">{renderEditor(target, rules, patch)}</div>}</RulesShell>
      <details className="rw-test-details"><summary>{translate("Test rules")}</summary><div className="rw-testbar">
        <button className="rw-btn" title={translate("Export these rules to a .config file")} onClick={doExport}>
          {translate("Export Settings...")}</button>
        <button className="rw-btn" title={translate("Import rules from a .config file")} onClick={doImport}>
          {translate("Import Settings")}</button>
        <input
          className="rw-test-input mono"
          type="text"
          value={testUrl}
          placeholder={translate("https://api.example.com/path — test which rules would match")}
          onChange={(e) => setTestUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') runTest()
          }}
        />
        <button className="rw-btn" onClick={runTest}>
          {translate("Test rules")}</button>
        {testResult && (
          <span className={'rw-test-result' + (testResult.matched > 0 ? ' hit' : '')}>
            {testResult.matched} / {testResult.total} {translate("rules match")}</span>
        )}
      </div></details>
    </ModalWindow>
  )
}

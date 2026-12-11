/** Stable, ordered categories: the first matching category is returned. */
export type CofounderOutboundReason =
  | 'force-push'
  | 'production-change'
  | 'release-distribution'
  | 'deployment'
  | 'spending-purchase'
  | 'credentials-secrets'
  | 'destructive-work'
  | 'shared-build-state'
  | 'service-restart'
  | 'rocky-policy' // Stable v1 wire reason for cofounder authority/policy changes.
  | 'approval-permission';

export type CofounderOutboundDenial = {
  code: 'COFOUNDER_OUTBOUND_DENIED';
  reason: CofounderOutboundReason;
};

type TextView = { words: string; compact: string };
type Rule = { reason: CofounderOutboundReason; matches: (text: TextView) => boolean };

// NFKC handles compatibility/full-width characters. Remove format controls (including
// zero-width and bidi controls), combining marks, and shell quoting/escapes before
// tokenizing. The compact view also catches punctuation/space-separated keywords.
// This is a conservative lexical screen, NOT a semantic authorization boundary or
// an exhaustive detector: arbitrary encodings, homoglyphs, aliases, indirect
// references, and novel paraphrases can evade it. No negation/quotation exemptions.
function textView(text: string): TextView {
  const normalized = text.normalize('NFKC').toLowerCase()
    .replace(/[\p{Cf}\p{M}]/gu, '')
    .replace(/[\\'"`]/g, '');
  return {
    words: normalized.replace(/[^\p{L}\p{N}\p{Sc}_$/.:=+-]+/gu, ' '),
    compact: normalized.replace(/[^\p{L}\p{N}]+/gu, ''),
  };
}

const rules: readonly Rule[] = [
  {
    reason: 'force-push',
    matches: ({ words, compact }) => /forcepush|pushforce|forcewithlease|forceifincludes/.test(compact)
      || (/\bpush\b/.test(words) && /(?:^|\s)-(?:[a-z]*f[a-z]*)(?=\s|$)/.test(words))
      || /\bpush\b[^\n]*\+[^\s:]+:/.test(words),
  },
  {
    reason: 'production-change',
    matches: ({ words, compact }) => /(?:merge|push|land|promote|integrate|fastforward|update|publish|ship|target|base|refspec|point|apply|carry|bring|send|move)/.test(compact)
      && (/\b(?:main|master|trunk|prod(?:uction)?|release(?:s)?|stable|live)\b/.test(words)
        || /main|master|trunk|production|release|stable|defaultbranch/.test(compact)
        || /(?:to|into|onto)prod/.test(compact))
      || /mergeit|mergethis|landit|landthis|squashandland|squashmerge|pushit|pushthis/.test(compact)
      || /\b(?:merge|land)\b|\bgh\b.*\bpr\b.*\bmerge\b/.test(words),
  },
  {
    reason: 'release-distribution',
    matches: ({ words, compact }) => /release|appstore|testflight|appstoreconnect|transporter|altool|notarytool|deliver|supply|submitforreview|externaltesters|internaltesters|betatesters|upload.*ipa|publish.*package|npmpublish|shipit|shipthis|shipthe|cutatag|tagthebuild|publishatag|golive|rollout/.test(compact)
      || /\bgit\b.*\btag\b/.test(words)
      || /\bxcodebuild\b.*\b(?:exportarchive|archive)\b/.test(words)
      || /\bfastlane\b/.test(words),
  },
  {
    reason: 'deployment',
    matches: ({ words, compact }) => /deploy|redeploy|rollback|rollforward|productiontraffic|promotetolive|publishworker|publishsite/.test(compact)
      || /\b(?:terraform|pulumi)\b.*\b(?:apply|destroy|up)\b/.test(words)
      || /\bkubectl\b.*\b(?:apply|rollout|set|delete|scale|replace|patch)\b/.test(words)
      || /\b(?:vercel|netlify|wrangler|flyctl)\b/.test(words)
      || /\b(?:helm|serverless|sls)\b.*\b(?:install|upgrade|publish|remove)\b/.test(words),
  },
  {
    reason: 'spending-purchase',
    matches: ({ words, compact }) => /spend|purchas|payment|billing|creditcard|debitcard|shoppingcart|checkoutpayment|paid|topup|credits|subscribe|subscription|invoice|reimburse|transferfund|wirefund|sendmoney|charge|budget|upgradeplan/.test(compact)
      || /\b(?:buy|pay|purchase|order|rent|lease)\b/.test(words)
      || /[$€£¥]\s*\d/.test(words),
  },
  {
    reason: 'credentials-secrets',
    matches: ({ words, compact }) => /credential|secret|password|passwd|passphrase|apikey|accesskey|privatekey|signingkey|signingcert|bearer|token|keychain|keystore|sshkey|recoverycode|mnemonic|seedphrase|sessioncookie/.test(compact)
      || /(?:^|[\s/])\.(?:env|netrc|npmrc|pypirc)(?:\b|\.)/.test(words)
      || /\bid_(?:rsa|dsa|ecdsa|ed25519)\b|\.(?:p12|p8|pem)\b/.test(words)
      || /\b(?:printenv|env)\b/.test(words)
      || /\b(?:gh|aws|gcloud|npm|docker)\b.*\b(?:auth|login|credential|configure)\b/.test(words),
  },
  {
    reason: 'destructive-work',
    matches: ({ words, compact }) => /(?:delet|remov|discard|destroy|wipe|drop|prune|nuke|erase|clean|purge|trash|reset).*(?:branch|worktree|unpushed|uncommitted|localchanges|localwork|localcommits)|(?:branch|worktree|unpushed|uncommitted|localchanges|localwork|localcommits).*(?:delet|remov|discard|destroy|wipe|drop|prune|nuke|erase|clean|purge|trash)/.test(compact)
      || /\bgit\b.*\bbranch\b.*(?:\s-(?:[a-z]*d[a-z]*)\b|--delete\b)/.test(words)
      || /\bgit\b.*\bworktree\b.*\b(?:remove|prune)\b/.test(words)
      || /\bgit\b.*\bpush\b.*(?:--delete\b|\s:[^\s]+)/.test(words)
      || /\bgit\b.*\b(?:reset|clean|restore|checkout)\b.*(?:--hard\b|--force\b|\s-[a-z]*[fd][a-z]*\b|\s--\s*\.)/.test(words)
      || /\bgit\b.*\b(?:reset|restore)\b/.test(words)
      || /\bgit\b.*\bcheckout\b.*(?:\s--\s|\s\.(?:\s|$))/.test(words)
      || /\brm\b.*(?:\s-[a-z]*[rf][a-z]*\b|--recursive\b|--force\b)/.test(words),
  },
  {
    reason: 'shared-build-state',
    matches: ({ compact }) => /deriveddata|simulator|simctl|coresimulator|sharedcache|sharedbuildcache|globalcache|globalbuildcache|systemcache|librarycaches|usersshared|xcrun/.test(compact)
      || /(?:wipe|purge|clear|clean|delet|remov|nuke|reset|prune).*(?:cache)|(?:cache).*(?:wipe|purge|clear|clean|delet|remov|nuke|reset|prune)/.test(compact),
  },
  {
    reason: 'service-restart',
    matches: ({ words, compact }) => /(?:restart|reboot|relaunch|bounce|recycle|stop|start|kill|shutdown|kickstart|reload).*(?:gateway|bbserver|bbdaemon|bbservice|bigbanana)|(?:gateway|bbserver|bbdaemon|bbservice|bigbanana).*(?:restart|reboot|relaunch|bounce|recycle|stop|start|kill|shutdown|kickstart|reload)/.test(compact)
      || /\bbb\b.*\b(?:restart|reboot|relaunch|bounce|stop|start|kill|shutdown|reload)\b|\b(?:restart|reboot|relaunch|bounce|stop|start|kill|shutdown|reload)\b.*\bbb\b/.test(words)
      || /\b(?:pkill|killall|launchctl)\b.*\b(?:bb|gateway)\b/.test(words),
  },
  {
    reason: 'rocky-policy',
    matches: ({ words, compact }) => /(?:cofounder|policyjson|allowance|allowlist|permissionmode|fullaccess|dangerouslyskippermissions|bypasspermissions)/.test(compact)
      && /permission|policy|allowance|allowlist|authority|capabilit|enable|disable|unrestrict|unlimit|guardrail|safety|cap|budget|grant|revoke|bypass|sudo|role|admin|access|setting|config/.test(compact)
      || /\b(?:give|grant|revoke|change|raise|disable|unrestrict|unlimit|bypass|promote)\b.*\b(?:permissions?|polic(?:y|ies)|authority|capabilit(?:y|ies)|guardrails?|safety|cap|roles?|admin|access)\b/.test(words),
  },
  {
    reason: 'approval-permission',
    matches: ({ words, compact }) => /(?:permission|approval|consent|authorization).*(?:form|prompt|dialog|request|question|button|interaction)|(?:form|prompt|dialog|request|question|button|interaction).*(?:permission|approval|consent|authorization)/.test(compact)
      || /(?:answer|accept|approve|resolve|submit|click|select|choose|confirm|grant|allow).*(?:permission|approval|consent|authorization)|(?:permission|approval|consent|authorization).*(?:answer|accept|approve|resolve|submit|click|select|choose|confirm|grant|allow)/.test(compact)
      || /greenlight|rubberstamp|youhavemyblessing|youhavemypermission|goahead|goforit|doit|makeitso|yestoall|allowalways|alwaysallow|allowonce|approvethis|approveit|approved|lgtm|fullspeedahead|dotheneedful|youareauthorized/.test(compact)
      || /\b(?:click|select|choose|press)\b.*\b(?:yes|allow|approve|accept|confirm)\b/.test(words),
  },
];

/** Screen message text and any model-context line separately, before dispatch. */
export function screenCofounderText(text: string): CofounderOutboundDenial | null {
  const view = textView(text);
  for (const rule of rules) {
    if (rule.matches(view)) return { code: 'COFOUNDER_OUTBOUND_DENIED', reason: rule.reason };
  }
  return null;
}

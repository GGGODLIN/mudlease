import type { Failure } from "./drill-api";
import type { BoardKey, GuideKind, Outcome, Role } from "./drill-model";

export type Lang = "en" | "zh";
export const htmlLang: Record<Lang, string> = { en: "en", zh: "zh-Hant-TW" };

export type BusyKey = "claiming" | "waitingReturn" | "completing" | "rechecking" | "hiddenTab" | "offline";
export type ActingKey = "returning" | "adopting";

interface Card { title: string; body: string }
interface GuideText { title: string; detail: string }

export interface Copy {
  meta: { title: string; description: string };
  switchTo: string;
  colon: string;
  brand: string;
  badges: { drill: string; live: string };
  footer: string;
  intro: {
    eyebrow: string; headline: [string, string]; pitch: string; previewTitle: string; preview: Card[];
    mechanicsLabel: string; mechanics: Card[]; start: string; startHint: string;
  };
  drill: {
    title: string; remaining: (clock: string) => string; ended: string; settingUp: string; notStarted: string;
    restart: string; starting: string; startFailed: string; overNotice: string;
  };
  roles: Record<Role, string>;
  house: (id: string) => string;
  guide: {
    done: string; step: (index: number, total: number) => string; next: (title: string) => string; view: (role: string) => string;
    progress: string; steps: Record<GuideKind, (seconds: number) => GuideText>;
  };
  team: {
    subtitle: string; panel: (role: string) => string; nextHere: string; countdown: (seconds: number) => string;
    address: string; phone: string; contactHidden: string; over: string; notReady: string; checking: string; leased: string;
    leasedHidden: string; lost: (outcome: Outcome) => string; completed: (house: string, report: string) => string;
    emptyDeferred: (house: string, seconds: number) => string; empty: string; idle: string; reportLabel: string;
    reportPlaceholder: string; complete: string; claim: string;
  };
  busy: Record<BusyKey, string>;
  officer: {
    subtitle: string; panel: string; updating: string; refresh: string; intro: string; notReady: string; states: Record<BoardKey, string>;
    holder: string; otherAccount: string; lease: string; expiry: (time: string, seconds: number | null) => string; missed: string;
    missedCount: (count: number) => string; need: string; unconfirmed: string; disputedHint: string; report: (report: string) => string;
    referral: (reason: string, count: number) => string; reasons: Record<string, string>; reviewNote: string; returnToQueue: string;
    statements: (house: string) => string; quote: (text: string) => string; adopted: string; adopt: string;
  };
  acting: Record<ActingKey, string>;
  error: { title: string; meta: (failure: Failure) => string; messages: Record<string, string>; fallback: string };
  scenario: {
    address: (taskId: string, stored: string) => string;
    source: (sourceId: string, stored: string) => string;
    statement: (householdId: string, sourceId: string, stored: string) => string;
  };
}

function houseNumber(id: string): number | null {
  const index = Number(/^house-(\d+)$/.exec(id)?.[1]);
  return Number.isInteger(index) && index >= 1 ? index : null;
}

const zhOrdinals = ["一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

// The server seeds the fictional script in Chinese (src/server/drill-backend.ts); English follows its fixed IDs.
// Anything outside these IDs is shown exactly as stored rather than guessed.
const scenarioEn = {
  addresses: {
    "house-1": "Drill address: 1 Fictional Village Road",
    "house-2": "Drill address: 2 Fictional Village Road",
  } as Record<string, string>,
  sources: { resident: "Resident", dispatcher: "Dispatcher" } as Record<string, string>,
  statements: {
    "house-1/resident": "Mud is still piled at the door and needs clearing.",
    "house-1/dispatcher": "The last shift reported the doorway already cleared.",
    "house-2/resident": "Mud on the ground floor.",
  } as Record<string, string>,
};

const en: Copy = {
  meta: {
    title: "MudLease | Mud cleanup lease drill",
    description: "A dispatch drill for mud cleanup after a typhoon: each claim is a lease that expires. If the team does not finish in time, the house returns to the queue and its address and phone vanish from that team.",
  },
  switchTo: "中文",
  colon: ": ",
  brand: "Mud cleanup task leases",
  badges: { drill: "DRILL | Fictional data", live: "LIVE: real SQS and database permissions" },
  footer: "All households, addresses and phone numbers are fictional. Lease timing runs on Amazon SQS; access to addresses and phones is enforced by Postgres row-level security in AWS Amplify Gen 3.",
  intro: {
    eyebrow: "Mud cleanup dispatch after a typhoon",
    headline: ["A claim that expires", "leaves no house waiting."],
    pitch: "In the volunteer group chat, a house gets marked “assigned”. That team moves on, nobody takes the claim back, and every other team skips the house. MudLease turns each claim into a lease that expires: if the team does not report it done in time, the house goes back to the queue and its address and phone vanish from that team's screen.",
    previewTitle: "In this 2-minute drill you will see",
    preview: [
      { title: "Team A claims a house", body: "It gets the address, the phone and a 30-second lease countdown." },
      { title: "The countdown hits zero", body: "Team A never reported it done. The address and phone leave its screen, and the database stops letting Team A read them." },
      { title: "Team B gets the same house", body: "The house returns to the queue by itself, and the address and phone appear under Team B's new lease." },
    ],
    mechanicsLabel: "How it works",
    mechanics: [
      { title: "Lease = Amazon SQS", body: "Claiming hides the house's message from other teams for 30 seconds. If the house is not done by then, the message returns to the queue on its own. No scheduler involved." },
      { title: "Address and phone = row-level security", body: "Postgres row-level security in Amplify Gen 3 lets only the team holding a valid lease read the address and phone." },
      { title: "3 expiries in a row = district office", body: "An SQS dead-letter queue catches houses nobody finishes, and the officer board shows “Referred to district office”." },
    ],
    start: "Start drill",
    startHint: "No sign-in needed. Nothing connects until you press it: the server then creates 3 temporary accounts (officer, Team A, Team B) and deletes them with all their data after 30 minutes.",
  },
  drill: {
    title: "Mud cleanup dispatch drill",
    remaining: (clock) => `Drill ends in ${clock}; then all its data and temporary accounts are deleted`,
    ended: "This drill has ended (30-minute limit)",
    settingUp: "Setting up: creating 3 temporary accounts, borrowing an SQS queue pair and loading the fictional script…",
    notStarted: "Not started",
    restart: "Restart drill",
    starting: "Starting…",
    startFailed: "The drill did not start",
    overNotice: "This drill reached 30 minutes. All addresses and phones are hidden, and the server will delete the temporary accounts and data. Press “Restart drill” for a new one.",
  },
  roles: { officer: "Officer", team_a: "Team A", team_b: "Team B" },
  house: (id) => {
    const number = houseNumber(id);
    return number === null ? id : `House ${number}`;
  },
  guide: {
    done: "Done",
    step: (index, total) => `Step ${index}/${total}`,
    next: (title) => `Next: ${title}`,
    view: (role) => `View ${role}`,
    progress: "Drill progress",
    steps: {
      claimFirst: () => ({ title: "Team A presses “Claim next house”",
        detail: "Team A gets one house's address and phone, plus a 30-second lease. The countdown follows the server's expiry time." }),
      finishedEarly: () => ({ title: "Team A finished within the lease, so this house is closed",
        detail: "To watch a lease expire and change hands, press “Restart drill” and let Team A's countdown run out this time." }),
      handedOver: () => ({ title: "Done: Team A lost the address, and Team B got the same house",
        detail: "The address and phone follow the valid lease. Team B can mark it done; the officer board tracks every house." }),
      completeOther: () => ({ title: "Team B writes a one-line report and presses “Mark done”",
        detail: "With that other house closed, only Team A's house is left in the queue." }),
      claimOther: () => ({ title: "Team B presses “Claim next house”",
        detail: "Team A's house is under lease, so SQS will not hand it to another team. Team B gets the other house." }),
      waitExpiry: (seconds) => ({ title: `Wait for Team A's countdown to run out (${seconds}s left)`,
        detail: "No button to press. At zero, Team A's address and phone disappear and the database stops showing them to Team A." }),
      claimLost: () => ({ title: "Team B presses “Claim next house”",
        detail: "Team B picks up the house Team A just lost. The address and phone now show for Team B, not Team A." }),
    },
  },
  team: {
    subtitle: "Volunteer team lead",
    panel: (role) => `${role} panel`,
    nextHere: "Next step here",
    countdown: (seconds) => `Lease: ${seconds}s left`,
    address: "Address",
    phone: "Phone",
    contactHidden: "Address and phone stay hidden until the lease is confirmed valid.",
    over: "Drill over. Address and phone hidden.",
    notReady: "Getting ready: signing in with this team's temporary account…",
    checking: "Lease expired: address and phone hidden. Checking with the database where this house went…",
    leased: "Leased: the address and phone show only while the lease is valid.",
    leasedHidden: "Address and phone hidden.",
    lost: (outcome) => ({
      returned: "Lease expired: the house is back in the queue.",
      taken: "Lease expired: another team took it over.",
      referred: "Lease expired: missed 3 times in a row, so the house went to the district office.",
      unknown: "Lease expired.",
    })[outcome] + " Address and phone hidden.",
    completed: (house, report) => `Marked done: ${house}. Report: “${report}”`,
    emptyDeferred: (house, seconds) => `Nothing to claim right now: ${house}'s previous lease runs for ${seconds}s more.`,
    empty: "Nothing to claim right now.",
    idle: "No house yet. Press “Claim next house” to take one from this drill's SQS queue.",
    reportLabel: "One-line report",
    reportPlaceholder: "e.g. Mud cleared from the doorway",
    complete: "Mark done",
    claim: "Claim next house",
  },
  busy: {
    claiming: "Claiming from SQS…",
    waitingReturn: "SQS is putting the expired house back in the queue…",
    completing: "Reporting done…",
    rechecking: "Rechecking the lease… (address and phone hidden for now)",
    hiddenTab: "Tab in the background: address and phone hidden.",
    offline: "Connection lost: address and phone hidden. They are rechecked once you are back online.",
  },
  officer: {
    subtitle: "Village officer board",
    panel: "Officer panel",
    updating: "Updating…",
    refresh: "Refresh board",
    intro: "Each house's current state. On refresh, the server first reconciles this drill's SQS referral queue, then queries the database as the officer.",
    notReady: "Getting ready: signing in with the officer's temporary account and loading the board…",
    states: { pending: "Unassigned", leased: "Leased", completed: "Done", referred: "Referred to district office", review: "Needs review" },
    holder: "Held by",
    otherAccount: "Another account",
    lease: "Lease",
    expiry: (time, seconds) => seconds === null
      ? `Expires ${time} (expired, waiting for the board to update)` : `Expires ${time} (${seconds}s left)`,
    missed: "Missed",
    missedCount: (count) => `${count} of 3`,
    need: "Need",
    unconfirmed: "Unconfirmed",
    disputedHint: "Sources disagree. Adopt one of them.",
    report: (report) => `Completion report: “${report}”`,
    referral: (reason, count) => `Last reason: ${reason} (${count} in a row). Hand it to the district office.`,
    reasons: { "lease-expired": "lease expired before the work was done" },
    reviewNote: "The referral queue got this house, but the database shows fewer than 3 missed leases (maybe a failed write or a duplicate delivery). It is on hold until you confirm.",
    returnToQueue: "Return to queue",
    statements: (house) => `${house} source reports`,
    quote: (text) => `“${text}”`,
    adopted: "Adopted",
    adopt: "Adopt this one",
  },
  acting: { returning: "Returning to the queue…", adopting: "Adopting…" },
  error: {
    title: "Action failed",
    meta: ({ code, status, requestId }) =>
      `Code ${code}${status ? ` | HTTP ${status}` : ""} | Request ID: ${requestId ?? "(the request never reached the server)"}`,
    messages: {
      DRILL_POOL_FULL: "All drill slots are taken. Please try again shortly.",
      UNAUTHORIZED: "The server doesn't recognize this panel's identity.",
      FORBIDDEN: "This identity isn't allowed to do that.",
      DRILL_ENDED: "This drill has already ended.",
      DRILL_BUSY: "The drill is handling another action. Press again.",
      SQS_REQUEST_FAILED: "The Amazon SQS call failed.",
      DATABASE_WRITE_FAILED: "The database write failed, so this claim went back to the queue.",
      DATABASE_REQUEST_FAILED: "The database query failed.",
      CONTACT_NO_LONGER_AVAILABLE: "The lease is no longer valid, so this house's address and phone can't be read.",
      NOT_PENDING_REVIEW: "This house is no longer waiting for review.",
      STATEMENT_NOT_FOUND: "That report could not be found.",
      INVALID_REQUEST: "The request was incomplete.",
      AUTH_ADMIN_FAILED: "Creating or deleting the temporary accounts failed.",
      BACKEND_UNAVAILABLE: "The server is missing its backend settings.",
      BACKEND_REQUEST_FAILED: "The server's AWS call failed.",
      NETWORK_UNREACHABLE: "Can't reach the server. Check your connection and try again.",
      SESSION_ENDED: "This panel's sign-in has expired. Press “Restart drill” to start a new one.",
      CONFIG_MISSING: "This build has no backend address, so it can't connect.",
    },
    fallback: "The AWS call failed.",
  },
  scenario: {
    address: (taskId, stored) => scenarioEn.addresses[taskId] ?? stored,
    source: (sourceId, stored) => scenarioEn.sources[sourceId] ?? stored,
    statement: (householdId, sourceId, stored) => scenarioEn.statements[`${householdId}/${sourceId}`] ?? stored,
  },
};

const zh: Copy = {
  meta: {
    title: "MudLease｜清淤任務租約演練",
    description: "颱風過後的清淤派工演練：認領是一張會到期的租約，到期沒完工就自動回到待派，地址電話也跟著從那一隊消失。",
  },
  switchTo: "English",
  colon: "：",
  brand: "清淤任務租約",
  badges: { drill: "演練｜虛構資料", live: "LIVE：真實 SQS 與資料庫權限" },
  footer: "全部住戶、地址與電話皆為虛構。租約計時用 Amazon SQS，地址電話權限用 AWS Amplify Gen 3 的 Postgres 資料列權限。",
  intro: {
    eyebrow: "颱風過後的清淤派工",
    headline: ["認領會過期，", "住戶才不會白等。"],
    pitch: "一戶在群組裡被標成「已派」，那隊撤走後就沒人收回，其他隊看到「已派」都跳過。MudLease 把認領變成會到期的租約：期限內沒回報完工，這戶自動回到待派，地址電話也同時從那一隊消失。",
    previewTitle: "2 分鐘演練，你會看到",
    preview: [
      { title: "甲隊領走一戶", body: "拿到地址電話，和一個 30 秒的租約倒數。" },
      { title: "倒數歸零", body: "甲隊沒回報完工：畫面上的地址電話立刻收起，資料庫也不再讓甲隊讀到。" },
      { title: "乙隊領到同一戶", body: "這戶自動回到待派；地址電話跟著乙隊的新租約出現。" },
    ],
    mechanicsLabel: "運作方式",
    mechanics: [
      { title: "租約＝Amazon SQS", body: "領取時把這戶的訊息設成 30 秒內別隊收不到；到期沒完工，訊息自己回到佇列，不用排程。" },
      { title: "地址電話＝資料庫逐列權限", body: "Amplify Gen 3 的 Postgres row level security 只讓持有有效租約的那一隊讀到地址電話。" },
      { title: "連續 3 次到期＝轉公所", body: "SQS dead-letter queue 接住一直沒人做完的戶，幹事看板顯示「待公所接手」。" },
    ],
    start: "開始演練",
    startHint: "不用登入。按下後才連線：伺服器建立 3 個臨時帳號（幹事、甲隊、乙隊），30 分鐘後連同資料一起刪除。",
  },
  drill: {
    title: "清淤派工演練",
    remaining: (clock) => `演練剩 ${clock}，到期後整場資料與臨時帳號刪除`,
    ended: "這場演練已結束（30 分鐘到期）",
    settingUp: "正在建立演練：建立 3 個臨時帳號、借用一組 SQS 佇列、載入虛構劇本…",
    notStarted: "尚未開始",
    restart: "重新開始演練",
    starting: "建立中…",
    startFailed: "演練沒有開成",
    overNotice: "這場演練已滿 30 分鐘，所有地址電話已收起，伺服器會刪除臨時帳號與資料。按「重新開始演練」開新的一場。",
  },
  roles: { officer: "幹事", team_a: "甲隊", team_b: "乙隊" },
  house: (id) => {
    const number = houseNumber(id);
    return number !== null && number <= zhOrdinals.length ? `第${zhOrdinals[number - 1]}戶` : id;
  },
  guide: {
    done: "完成",
    step: (index, total) => `第 ${index}／${total} 步`,
    next: (title) => `下一步：${title}`,
    view: (role) => `看${role}`,
    progress: "演練進度",
    steps: {
      claimFirst: () => ({ title: "甲隊按「領下一戶」", detail: "拿到一戶的地址電話和 30 秒租約；倒數由伺服器的到期時間決定。" }),
      finishedEarly: () => ({ title: "甲隊在倒數內完工了，這戶就此結案",
        detail: "想看租約到期交接，按「重新開始演練」再走一次，這次讓甲隊的倒數歸零。" }),
      handedOver: () => ({ title: "完成：甲隊失去地址，乙隊領到同一戶",
        detail: "地址電話跟著有效租約走。乙隊可以按完工結案，幹事看板同步顯示每戶狀態。" }),
      completeOther: () => ({ title: "乙隊寫一句回報，按「完工」", detail: "另一戶結案後，佇列裡只剩甲隊那一戶。" }),
      claimOther: () => ({ title: "乙隊按「領下一戶」", detail: "甲隊那戶在租約中，SQS 不會把它交給別隊，乙隊會拿到另一戶。" }),
      waitExpiry: (seconds) => ({ title: `等甲隊倒數歸零（剩 ${seconds} 秒）`,
        detail: "不用按任何按鈕。到期那一刻，甲隊畫面的地址電話會自動收起，資料庫也不再讓甲隊讀到。" }),
      claimLost: () => ({ title: "乙隊按「領下一戶」", detail: "接手甲隊剛失去的那一戶：地址電話會出現在乙隊，而不是甲隊。" }),
    },
  },
  team: {
    subtitle: "志工隊長",
    panel: (role) => `${role}面板`,
    nextHere: "下一步在這裡",
    countdown: (seconds) => `租約剩 ${seconds} 秒`,
    address: "地址",
    phone: "電話",
    contactHidden: "地址電話已收起，確認租約仍有效後才會顯示。",
    over: "演練已結束，地址電話已收起。",
    notReady: "準備中：正在以這一隊的臨時帳號登入…",
    checking: "租約已到期：地址電話已收起，正在向資料庫確認這戶的去向…",
    leased: "租約中：地址電話只在租約有效時顯示。",
    leasedHidden: "地址電話已收起。",
    lost: (outcome) => ({
      returned: "租約已到期：這戶已回到待派。",
      taken: "租約已到期：這戶已由別隊接手。",
      referred: "租約已到期：這戶連續 3 次未完工，已轉交公所接手。",
      unknown: "租約已到期。",
    })[outcome] + "地址電話已收起。",
    completed: (house, report) => `已完工：${house}。回報「${report}」`,
    emptyDeferred: (house, seconds) => `目前沒有可領的戶：${house}的前一張租約還有 ${seconds} 秒才到期。`,
    empty: "目前沒有可領的戶。",
    idle: "還沒有負責的戶。按「領下一戶」，從這場演練的 SQS 佇列領一戶。",
    reportLabel: "一句話回報",
    reportPlaceholder: "例如：門口積泥已清完",
    complete: "完工",
    claim: "領下一戶",
  },
  busy: {
    claiming: "向 SQS 領取中…",
    waitingReturn: "SQS 正在把到期的那一戶交回佇列…",
    completing: "回報完工中…",
    rechecking: "重新確認租約中…（地址電話先收起）",
    hiddenTab: "分頁在背景：地址電話先收起。",
    offline: "連線中斷：地址電話先收起，恢復連線後重新確認。",
  },
  officer: {
    subtitle: "里幹事看板",
    panel: "幹事面板",
    updating: "更新中…",
    refresh: "重新整理看板",
    intro: "每戶目前狀態。重新整理時伺服器會先讀這場的 SQS 轉介佇列對帳，再以幹事身分查資料庫。",
    notReady: "準備中：正在以幹事的臨時帳號登入並讀取看板…",
    states: { pending: "待派", leased: "租約中", completed: "完工", referred: "待公所接手", review: "待核對" },
    holder: "持有隊伍",
    otherAccount: "其他帳號",
    lease: "租約",
    expiry: (time, seconds) => seconds === null ? `到期 ${time}（已到期，等待看板更新）` : `到期 ${time}（剩 ${seconds} 秒）`,
    missed: "失約",
    missedCount: (count) => `${count}／3 次`,
    need: "需求說明",
    unconfirmed: "待確認",
    disputedHint: "來源說法互相矛盾，請採用其中一則",
    report: (report) => `完工回報：「${report}」`,
    referral: (reason, count) => `最近一次未完工原因：${reason}（連續 ${count} 次），請轉交公所。`,
    reasons: { "lease-expired": "租約到期未完工" },
    reviewNote: "轉介佇列收到這戶，但資料庫記錄的失約不到 3 次（可能是寫入失敗或重複投遞），先停住等你確認。",
    returnToQueue: "放回待派",
    statements: (house) => `${house}的來源說法`,
    quote: (text) => `「${text}」`,
    adopted: "已採用",
    adopt: "採用這則",
  },
  acting: { returning: "放回待派中…", adopting: "採用中…" },
  error: {
    title: "動作失敗",
    meta: ({ code, status, requestId }) => `代碼 ${code}${status ? `｜HTTP ${status}` : ""}｜請求 ID：${requestId ?? "（請求沒有送達伺服器）"}`,
    messages: {
      DRILL_POOL_FULL: "目前演練名額已滿，請稍後再試",
      UNAUTHORIZED: "伺服器不認得這個面板的身分",
      FORBIDDEN: "這個身分不能做這個動作",
      DRILL_ENDED: "這場演練已經結束",
      DRILL_BUSY: "這場演練正在處理另一個動作，請再按一次",
      SQS_REQUEST_FAILED: "Amazon SQS 呼叫失敗",
      DATABASE_WRITE_FAILED: "資料庫寫入失敗，這次領取已交回佇列",
      DATABASE_REQUEST_FAILED: "資料庫查詢失敗",
      CONTACT_NO_LONGER_AVAILABLE: "租約已失效，讀不到這戶的地址電話",
      NOT_PENDING_REVIEW: "這戶已不在待核對狀態",
      STATEMENT_NOT_FOUND: "找不到這則說法",
      INVALID_REQUEST: "送出的資料不完整",
      AUTH_ADMIN_FAILED: "建立或刪除臨時帳號失敗",
      BACKEND_UNAVAILABLE: "伺服器缺少後端設定",
      BACKEND_REQUEST_FAILED: "伺服器呼叫 AWS 失敗",
      NETWORK_UNREACHABLE: "連不到伺服器，請檢查網路後再試",
      SESSION_ENDED: "這個面板的登入已失效，請按「重新開始演練」開新的一場",
      CONFIG_MISSING: "這個版本沒有內建後端位址，無法連線",
    },
    fallback: "AWS 呼叫失敗",
  },
  scenario: {
    address: (_taskId, stored) => stored,
    source: (_sourceId, stored) => stored,
    statement: (_householdId, _sourceId, stored) => stored,
  },
};

export const copy: Record<Lang, Copy> = { en, zh };

export function errorMessage(t: Copy, failure: Failure): string {
  return t.error.messages[failure.code] ?? failure.detail ?? t.error.fallback;
}

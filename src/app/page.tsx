import { DrillApp } from "@/components/drill-app";

const preview = [
  { title: "甲隊領走一戶", body: "拿到地址電話，和一個 30 秒的租約倒數。" },
  { title: "倒數歸零", body: "甲隊沒回報完工：畫面上的地址電話立刻收起，資料庫也不再讓甲隊讀到。" },
  { title: "乙隊領到同一戶", body: "這戶自動回到待派；地址電話跟著乙隊的新租約出現。" },
];

const mechanics = [
  { title: "租約＝Amazon SQS", body: "領取時把這戶的訊息設成 30 秒內別隊收不到；到期沒完工，訊息自己回到佇列，不用排程。" },
  { title: "地址電話＝資料庫逐列權限", body: "Amplify Gen 3 的 Postgres row level security 只讓持有有效租約的那一隊讀到地址電話。" },
  { title: "連續 3 次到期＝轉公所", body: "SQS dead-letter queue 接住一直沒人做完的戶，幹事看板顯示「待公所接手」。" },
];

function Hero() {
  return (
    <section className="grid gap-8 lg:grid-cols-[1.15fr_1fr] lg:items-center">
      <div>
        <p className="text-sm font-semibold tracking-wide text-amber-700">颱風過後的清淤派工</p>
        <h1 className="mt-2 text-4xl font-bold leading-tight tracking-tight text-stone-900 sm:text-5xl">
          認領會過期，<br />住戶才不會白等。
        </h1>
        <p className="mt-4 max-w-xl text-lg leading-relaxed text-stone-700">
          一戶在群組裡被標成「已派」，那隊撤走後就沒人收回，其他隊看到「已派」都跳過。
          MudLease 把認領變成會到期的租約：期限內沒回報完工，這戶自動回到待派，地址電話也同時從那一隊消失。
        </p>
      </div>
      <ol className="flex flex-col gap-3 rounded-2xl border border-stone-200 bg-white p-5 shadow-sm">
        <li className="text-sm font-semibold text-stone-500">2 分鐘演練，你會看到</li>
        {preview.map((item, index) => (
          <li key={item.title} className="flex gap-3">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-500 text-sm font-bold text-white">{index + 1}</span>
            <p className="text-stone-800"><span className="font-semibold">{item.title}</span>：{item.body}</p>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Mechanics() {
  return (
    <section className="grid gap-3 sm:grid-cols-3" aria-label="運作方式">
      {mechanics.map((item) => (
        <div key={item.title} className="rounded-2xl border border-stone-200 bg-white p-4">
          <h2 className="font-semibold text-stone-900">{item.title}</h2>
          <p className="mt-1 text-sm leading-relaxed text-stone-600">{item.body}</p>
        </div>
      ))}
    </section>
  );
}

export default function Home() {
  return <DrillApp hero={<Hero />} details={<Mechanics />} />;
}

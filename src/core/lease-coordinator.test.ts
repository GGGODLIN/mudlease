import { expect, test } from "vitest";
import { createLeaseCoordinator } from "./lease-coordinator";
import type { LeaseStore, StartDrill } from "./lease-ports";
import { MemoryLeaseStore, SimulatedSqs } from "./lease-test-adapters";

const house = { id: "house-1", address: "Example street 1", phone: "000-000" };
const drill = { eventId: "drill", queueGroupId: "group", tasks: [house] } satisfies StartDrill;
const { eventId, queueGroupId } = drill;
const finish = { eventId, taskId: house.id, teamId: "A", leaseId: 1, report: "Cleared" };

async function setup() {
  let now = 0;
  const clock = () => now;
  const queue = new SimulatedSqs(clock);
  const store = new MemoryLeaseStore();
  const coordinator = createLeaseCoordinator({ queue, store, now: clock });
  const started = await coordinator.startDrill(drill);
  return {
    queue, store, coordinator, started,
    claim: (teamId = "A") => coordinator.claimNext(eventId, teamId),
    board: () => coordinator.readBoard(eventId),
    setTime: (time: number) => { now = time; },
  };
}

test("01 開場後甲隊獨占 30 秒，到期乙隊取得同一戶", async () => {
  const { claim, started, setTime, queue } = await setup();
  expect.soft(started.endsAt).toBe(7_200_000);
  expect.soft(queue.inspect(queueGroupId)).toMatchObject([{ eventId, taskId: house.id }]);
  expect.soft(await claim()).toEqual({ status: "leased", taskId: house.id, teamId: "A", leaseId: 1,
    expiresAt: 30_000, address: house.address, phone: house.phone });
  expect.soft(await claim("B")).toEqual({ status: "empty" });
  setTime(30_000);
  expect(await claim("B")).toMatchObject({ status: "leased", taskId: house.id, leaseId: 2, teamId: "B", expiresAt: 60_000 });
});

test("02 只有持租約的隊伍能完工且完工訊息被刪除", async () => {
  const { claim, coordinator, board, queue, setTime } = await setup();
  expect.soft(await claim()).toMatchObject({ status: "leased", taskId: house.id });
  expect.soft(queue.inspect(queueGroupId)).toMatchObject([{ taskId: house.id, receiveCount: 1 }]);
  expect.soft(await coordinator.complete({ ...finish, teamId: "B" })).toEqual({ status: "rejected" });
  expect.soft(await coordinator.complete(finish)).toEqual({ status: "completed", cleanupPending: false });
  expect.soft(queue.inspect(queueGroupId)).toEqual([]);
  expect.soft(await board()).toEqual([{ id: house.id, state: "completed", report: "Cleared", missedLeases: 0 }]);
  setTime(30_000);
  expect(await claim("B")).toEqual({ status: "empty" });
});

test("03 重複投遞只使用舊租約剩餘的 visibility", async () => {
  const { claim, queue, board, setTime, store } = await setup();
  expect.soft(await claim()).toMatchObject({ status: "leased", taskId: house.id });
  setTime(10_000);
  expect.soft(queue.injectDuplicate(queueGroupId, house.id)).toBe(true);
  expect.soft(await claim("B")).toMatchObject({ status: "empty" });
  expect.soft(queue.inspect(queueGroupId)).toMatchObject([{ taskId: house.id, visibleAt: 30_000, receiveCount: 2 }]);
  expect.soft(await board()).toEqual([{ id: house.id, state: "leased", teamId: "A", expiresAt: 30_000, missedLeases: 0 }]);
  expect((await store.readTask(eventId, house.id))?.leases).toMatchObject([{ id: 1, teamId: "A" }]);
});

test("04 到期前半秒拒領，訊息重現時兩個呼叫只派出一張租約", async () => {
  const { claim, queue, store, setTime } = await setup();
  expect.soft(await claim()).toMatchObject({ status: "leased", leaseId: 1 });
  setTime(29_500);
  expect.soft(queue.injectDuplicate(queueGroupId, house.id)).toBe(true);
  expect.soft(await claim("B")).toMatchObject({ status: "empty" });
  setTime(30_500);
  const results = await Promise.all([claim("B"), claim("A")]);
  expect.soft(results.filter((result) => result.status === "leased")).toMatchObject([{ taskId: house.id, leaseId: 2, expiresAt: 60_500 }]);
  expect((await store.readTask(eventId, house.id))?.leases.filter((lease) => lease.expiresAt > 30_500))
    .toMatchObject([{ id: 2, expiresAt: 60_500 }]);
});

test("租約寫入後若回應延遲到租約已到期，只交給下一個持有者", async () => {
  let time = 0;
  const now = () => time;
  const queue = new SimulatedSqs(now);
  class DelayedFirstInsert extends MemoryLeaseStore {
    override async insertLease(...input: Parameters<LeaseStore["insertLease"]>) {
      await super.insertLease(...input);
      if (time === 0) time = 30_000;
    }
  }
  const coordinator = createLeaseCoordinator({ queue, store: new DelayedFirstInsert(), now });
  await coordinator.startDrill(drill);
  expect.soft(await coordinator.claimNext(eventId, "A")).toEqual({ status: "empty" });
  expect(await coordinator.claimNext(eventId, "B")).toMatchObject({ status: "leased", taskId: house.id,
    leaseId: 2, expiresAt: 60_000, address: house.address });
});

test("05 寫入失敗不回傳地址，立即重現並保留接收次數", async () => {
  const { claim, queue, store } = await setup();
  store.failNextInsert = true;
  expect.soft(await claim()).toEqual({ status: "storage-error" });
  expect.soft((await store.readTask(eventId, house.id))?.leases).toEqual([]);
  expect.soft(queue.inspect(queueGroupId)).toMatchObject([{ taskId: house.id, visibleAt: 0, receiveCount: 1 }]);
  expect.soft(await claim("B")).toMatchObject({ status: "leased", taskId: house.id, leaseId: 1, address: house.address });
  expect(queue.inspect(queueGroupId)).toMatchObject([{ taskId: house.id, receiveCount: 2 }]);
});

test("06 刪除失敗仍完工，重收時補刪且不再出租", async () => {
  const { claim, queue, store, coordinator, board, setTime } = await setup();
  expect.soft(await claim()).toMatchObject({ status: "leased", taskId: house.id });
  queue.failNextDelete = true;
  expect.soft(await coordinator.complete(finish)).toEqual({ status: "completed", cleanupPending: true });
  expect.soft(queue.inspect(queueGroupId)).toMatchObject([{ taskId: house.id, receiveCount: 1 }]);
  setTime(30_000);
  expect.soft(await claim("B")).toEqual({ status: "empty" });
  expect.soft(queue.inspect(queueGroupId)).toEqual([]);
  expect.soft((await store.readTask(eventId, house.id))?.leases).toMatchObject([{ id: 1, teamId: "A" }]);
  expect(await board()).toMatchObject([{ id: house.id, state: "completed", report: "Cleared" }]);
});

test("完工後先刪到另一則同戶訊息，看板仍補刪原訊息", async () => {
  const { claim, queue, coordinator, board } = await setup();
  expect(await claim()).toMatchObject({ status: "leased", taskId: house.id });
  queue.failNextDelete = true;
  expect(await coordinator.complete(finish)).toEqual({ status: "completed", cleanupPending: true });
  await queue.send(queueGroupId, { eventId, taskId: house.id });
  expect(queue.inspect(queueGroupId)).toMatchObject([{ receiveCount: 1 }, { receiveCount: 0 }]);
  expect(await claim("B")).toEqual({ status: "empty" });
  expect(queue.inspect(queueGroupId)).toMatchObject([{ taskId: house.id, receiveCount: 1 }]);
  expect(await board()).toMatchObject([{ id: house.id, state: "completed", report: "Cleared" }]);
  expect(queue.inspect(queueGroupId)).toEqual([]);
});

test("07 第三張租約到期後即轉介，重收走 redrive", async () => {
  const { claim, board, queue, setTime } = await setup();
  for (const index of [1, 2, 3]) {
    expect.soft(await claim()).toMatchObject({ status: "leased", taskId: house.id, leaseId: index });
    setTime(index * 30_000);
  }
  expect.soft(await board()).toEqual([{ id: house.id, state: "referred", missedLeases: 3, reason: "lease-expired" }]);
  expect.soft(await claim("B")).toEqual({ status: "empty" });
  expect(queue.inspect(queueGroupId)).toMatchObject([{ taskId: house.id, kind: "dead-letter", receiveCount: 3 }]);
});

test("08 對帳依失約數顯示轉介或待核對，放回待派後可領取", async () => {
  const { claim, queue, store, coordinator, board, setTime } = await setup();
  for (let attempt = 0; attempt < 3; attempt++) {
    store.failNextInsert = true;
    expect.soft(await claim()).toEqual({ status: "storage-error" });
  }
  expect.soft(await claim()).toEqual({ status: "empty" });
  expect.soft(queue.inspect(queueGroupId)).toMatchObject([{ taskId: house.id, kind: "dead-letter", receiveCount: 3 }]);
  expect.soft(await board()).toEqual([{ id: house.id, state: "pending", missedLeases: 0, needsReview: true }]);
  expect.soft(queue.inspect(queueGroupId)).toEqual([]);
  expect.soft(await coordinator.returnToDispatch(eventId, house.id)).toBe(true);
  for (const index of [1, 2, 3]) {
    expect.soft(await claim()).toMatchObject({ status: "leased", taskId: house.id, leaseId: index });
    setTime(index * 30_000);
  }
  expect.soft(await claim()).toEqual({ status: "empty" });
  expect.soft(await board()).toEqual([{ id: house.id, state: "referred", missedLeases: 3, reason: "lease-expired" }]);
  expect.soft(queue.inspect(queueGroupId)).toEqual([]);
  expect(await coordinator.returnToDispatch(eventId, house.id)).toBe(false);
});

test("09 第一戶被領走後，空佇列回目前沒有待派", async () => {
  const { claim } = await setup();
  expect.soft(await claim()).toMatchObject({ status: "leased", taskId: house.id });
  expect(await claim("B")).toEqual({ status: "empty" });
});

test("10 演練到期即拒領，仍在佇列的訊息沒有被接收", async () => {
  const { claim, setTime, queue, store } = await setup();
  setTime(7_200_000);
  expect.soft(await claim()).toEqual({ status: "ended" });
  expect.soft(queue.inspect(queueGroupId)).toMatchObject([{ taskId: house.id, receiveCount: 0 }]);
  expect((await store.readTask(eventId, house.id))?.leases).toEqual([]);
});

test("11 本場佇列中的外場訊息被刪除，接著仍可領到本場任務", async () => {
  const { queue, claim, setTime, store } = await setup();
  expect.soft(await claim()).toMatchObject({ status: "leased", taskId: house.id });
  await queue.send(queueGroupId, { eventId: "other-drill", taskId: house.id });
  expect.soft(queue.inspect(queueGroupId)).toContainEqual(expect.objectContaining({ eventId: "other-drill", taskId: house.id }));
  expect.soft(await claim("B")).toEqual({ status: "empty" });
  expect.soft(queue.inspect(queueGroupId)).toMatchObject([{ eventId, taskId: house.id }]);
  expect.soft((await store.readTask(eventId, house.id))?.leases).toMatchObject([{ id: 1, teamId: "A" }]);
  setTime(30_000);
  expect(await claim("B")).toMatchObject({ status: "leased", taskId: house.id, leaseId: 2 });
});

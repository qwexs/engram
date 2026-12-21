import {expect, test} from "bun:test";
import {telegramRuleNotice, selectNoticeItem, type OptimisticRuleNotificationV1} from "../src/oll/adaptation-store";

test("Telegram uses words instead of item numbers and preserves meaningful numbers",()=>{
  const item = {number:1, status:"active", originalScope:{level:"person",subject:"telegram:42"},ruleText:"В отчёте оставлять 3 примера."};
  const notice = {items:[item],messageText:"⭐ Проснулась мудрее.\n\n> **1.** В отчёте оставлять 3 примера.",targetSession:"telegram-direct-42"} as OptimisticRuleNotificationV1;
  expect(telegramRuleNotice(notice)).toBe("⭐ Проснулась мудрее.\n\n> В отчёте оставлять 3 примера.\n\n📍 Буду учитывать только в личной переписке.\n\nМожете ответить «для агента», «только здесь» или «отменить».");
  expect(selectNoticeItem(notice)).toBe(1);
  notice.items.push({...notice.items[0],number:2,ruleText:"В отчёте начинать с итога."});
  expect(telegramRuleNotice(notice)).not.toContain("**");
  expect(()=>selectNoticeItem(notice)).toThrow();
  expect(()=>selectNoticeItem(notice,"В отчёте")).toThrow();
  expect(selectNoticeItem(notice,"начинать с итога")).toBe(2);
});

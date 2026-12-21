import { test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sha256Digest as digest } from "../src/oll/handoff-v2";
import { activateCandidateRuleOptimistically, acknowledgeRuleActivationNotification,
  changeNotificationScope, suspendRulesFromNotification } from "../src/oll/adaptation-store";
import { resolveRuleContext } from "../src/oll/rule-context";

test("exact operator reply moves one rule, preserves rollback and rejects stale replies", () => {
  const workspace = mkdtempSync(join(tmpdir(),"oll-scope-"));
  try {
    const env = { workspace, stateRoot: workspace };
    mkdirSync(join(workspace,"oll"));
    writeFileSync(join(workspace,"engram.json"),JSON.stringify({ workspace:{id:"main"},oll:{adaptation:{mode:"active"}} }));
    const actorContext = {trusted:true, channel:"telegram",accountId:"default",actorId:"42",contextKind:"direct"} as const;
    writeFileSync(join(workspace,"oll/actors.v1.json"), JSON.stringify({schema:"oll.actor-registry.v1",revision:1,
      principals:[{principalId:"owner",transportBindings:[actorContext],grants:[{workspaceId:"main",scope:"oll:local",
        actions:["rule:manage","rule:approve"],maxRisk:"medium"}]}]}));
    const targetSession = "telegram-direct-42";
    const {notification} = activateCandidateRuleOptimistically({...env, scope:{level:"person",subject:"telegram:42"},
      rule:"Use this report format",sourceCandidates:[digest("one")],expectedImprovement:"Brief reports",
      costOfInaction:"Confusion",rollbackRef:"test",runId:crypto.randomUUID(),actionId:digest("act"),
      operationId:digest("op"),planId:digest("plan"),batchId:"batch:test",notificationSession:targetSession});
    expect(notification.messageText).toContain("личной переписке");
    expect(notification.messageText).toContain("1 — для агента");
    acknowledgeRuleActivationNotification({workspace,notificationId:notification.notificationId,messageId:"10"});
    const request = {...env,actorContext,targetSession,replyMessageId:"10",messageId:"11",itemNumber:1,destination:"workspace" as const};
    const group = () => resolveRuleContext({...env,target:{workspaceId:"main",sessionKind:"topic-thread",multiPerson:true,
      domainSubjects:["topic"],personSubjects:[]}}).rules.length;
    expect(group()).toBe(0);
    for(const override of [{replyMessageId:"9"},{itemNumber:2},{targetSession:"telegram-direct-43"},
      {actorContext:{...actorContext,accountId:"other"}},{actorContext:{...actorContext,contextKind:"group" as const}}])
      expect(()=>changeNotificationScope({...request,...override})).toThrow();
    expect(changeNotificationScope(request).changed).toBe(true);
    expect(group()).toBe(1);
    expect(changeNotificationScope(request).changed).toBe(false);
    changeNotificationScope({...request,messageId:"12",destination:"original"});
    expect(group()).toBe(0);
    expect(()=>changeNotificationScope(request)).toThrow();
    suspendRulesFromNotification({...env,replyMessageId:"10",itemNumbers:[1]});
    expect(()=>changeNotificationScope({...request,messageId:"13"})).toThrow();
  } finally { rmSync(workspace,{recursive:true,force:true}); }
});

test("group reply requires explicit grants and cannot leak into another group or direct chat", () => {
  const workspace = mkdtempSync(join(tmpdir(),"oll-group-"));
  try {
    const env = {workspace,stateRoot:workspace};
    const scope = {level:"domain",subject:"reports"} as const;
    const targetSession = "telegram-group--1001-topic-7";
    mkdirSync(join(workspace,"oll"));
    mkdirSync(join(workspace,"memory/domains/reports"),{recursive:true});
    writeFileSync(join(workspace,"engram.json"),JSON.stringify({workspace:{id:"main"},oll:{adaptation:{mode:"active"},
      candidateScopeRegistry:{sourceAuthorities:{daily:{[targetSession]:scope}}}}}));
    const actorContext = {trusted:true,channel:"telegram",accountId:"default",actorId:"42",contextKind:"topic"} as const;
    const grants = (scopes:string[]) => writeFileSync(join(workspace,"oll/actors.v1.json"),JSON.stringify({
      schema:"oll.actor-registry.v1",revision:1,principals:[{principalId:"owner",transportBindings:[actorContext],
      grants:scopes.map(scope=>({scope,workspaceId:"main",actions:["rule:manage","rule:approve"],maxRisk:"medium"}))}]}));
    const {notification}=activateCandidateRuleOptimistically({...env,scope,rule:"Use concise reports",sourceCandidates:[digest("one")],
      expectedImprovement:"Brief reports",costOfInaction:"Confusion",rollbackRef:"test",runId:crypto.randomUUID(),
      actionId:digest("act"),operationId:digest("op"),planId:digest("plan"),batchId:"batch:test",notificationSession:targetSession});
    expect(notification.messageText).toContain("этой теме");
    acknowledgeRuleActivationNotification({workspace,notificationId:notification.notificationId,messageId:"10"});
    const request={...env,actorContext,targetSession,replyMessageId:"10",messageId:"11",itemNumber:1,destination:"group" as const};
    grants(["oll:local","domain:reports"]);
    expect(()=>changeNotificationScope(request)).toThrow("not authorized");
    grants(["workspace","domain:reports"]);
    expect(()=>changeNotificationScope({...request,targetSession:"telegram-group--1001-topic-8"})).toThrow();
    expect(changeNotificationScope(request).changed).toBe(true);
    function count(telegramGroupId:string,domain:string,multiPerson=true) {
      return resolveRuleContext({...env,target:{workspaceId:"main",sessionKind:multiPerson?"topic-thread":"peer-direct",
        multiPerson,telegramGroupId,domainSubjects:[domain],personSubjects:[]}}).rules.length;
    }
    expect(count("-1001","reports")).toBe(1);
    expect(count("-1001","another")).toBe(1);
    expect(count("-1002","reports")).toBe(0);
    expect(count("-1001","reports",false)).toBe(0);
    changeNotificationScope({...request,messageId:"12",destination:"original"});
    expect(count("-1001","another")).toBe(0);
  } finally { rmSync(workspace,{recursive:true,force:true}); }
});

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { indexFixture } from "../helpers.js";
import { level3Slice, recursionOf, findSymbol, impactReport, nodeDetail, graphSlice, LEVEL3_MAX_NODES } from "../../src/application/query.js";
import { indexWorkspace } from "../../src/application/index.js";
import { viewerApi } from "../../src/cli/serve.js";
import { GraphStore } from "../../src/graph/store.js";
import { LEVEL3_NODE_KINDS, LEVEL3_EDGE_KINDS, type GraphNode } from "../../src/domain/kinds.js";

/**
 * Level 3 (docs/level3.md, VW-3/R8/R9, D11 flat): the inside of one unit for every language.
 * Fixture f60_level3 has one function f per language with the same shape: a loop with continue/break, an if/else-if,
 * try/catch where the language has it, a switch/match, an early return, a nested lambda (one statement; its body is not
 * part of the flow, but its reads of the outer locals are captures) and a shadowed local where the language allows one.
 * Each expected chart was checked by reading its source file: step labels are source text, flows carry their arm labels,
 * reads/writes name the variable and the line of its binding (so a shadowed local is a different variable).
 */

type Sig = { vars: string[]; steps: string[]; flows: string[]; reads: string[]; writes: string[] };
const EXPECTED: Record<string, Sig> = {
  "c.c": {"vars":["parameter n@1","parameter limit@1","local total@2","local i@3","local total@19"],"steps":["statement 2:int total = 0;","loop 3:for (int i = 0; i < n; i++)","branch 4:i == 2","exit 4:continue;","branch 5:i > limit","exit 5:break;","statement 6:total += i;","branch 8:total","exit 10:return -1;","statement 13:total = 3;","exit 14:break;","statement 16:total = 4;","statement 19:int total = 9;","statement 20:use(total);","exit 22:return total;"],"flows":["13:total = 3; > 14:break; [next]","14:break; > 19:int total = 9; [exit]","16:total = 4; > 19:int total = 9; [next]","19:int total = 9; > 20:use(total); [next]","20:use(total); > 22:return total; [next]","2:int total = 0; > 3:for (int i = 0; i < n; i++) [next]","3:for (int i = 0; i < n; i++) > 4:i == 2 [body]","3:for (int i = 0; i < n; i++) > 8:total [exit]","4:continue; > 3:for (int i = 0; i < n; i++) [back]","4:i == 2 > 4:continue; [then]","4:i == 2 > 5:i > limit [else]","5:break; > 8:total [exit]","5:i > limit > 5:break; [then]","5:i > limit > 6:total += i; [else]","6:total += i; > 3:for (int i = 0; i < n; i++) [back]","8:total > 10:return -1; [case 0]","8:total > 13:total = 3; [case 1]","8:total > 13:total = 3; [case 2]","8:total > 16:total = 4; [default]","start > 2:int total = 0; [start]"],"reads":["20:use(total); : total@19","22:return total; : total@2","3:for (int i = 0; i < n; i++) : i@3","3:for (int i = 0; i < n; i++) : n@1","4:i == 2 : i@3","5:i > limit : i@3","5:i > limit : limit@1","6:total += i; : i@3","6:total += i; : total@2","8:total : total@2"],"writes":["13:total = 3; : total@2","16:total = 4; : total@2","19:int total = 9; : total@19","2:int total = 0; : total@2","3:for (int i = 0; i < n; i++) : i@3","6:total += i; : total@2"]},
  "cpp.cpp": {"vars":["parameter n@1","local total@2","local i@3","local err@9"],"steps":["statement 2:int total = 0;","loop 3:for (int i = 0; i < n; i++)","branch 4:i == 2","exit 4:continue;","statement 5:total += i;","branch 7:try","statement 8:save(total);","statement 10:log(err);","exit 12:return total;"],"flows":["10:log(err); > 12:return total; [next]","2:int total = 0; > 3:for (int i = 0; i < n; i++) [next]","3:for (int i = 0; i < n; i++) > 4:i == 2 [body]","3:for (int i = 0; i < n; i++) > 7:try [exit]","4:continue; > 3:for (int i = 0; i < n; i++) [back]","4:i == 2 > 4:continue; [then]","4:i == 2 > 5:total += i; [else]","5:total += i; > 3:for (int i = 0; i < n; i++) [back]","7:try > 10:log(err); [catch]","7:try > 8:save(total); [body]","8:save(total); > 12:return total; [next]","start > 2:int total = 0; [start]"],"reads":["10:log(err); : err@9","12:return total; : total@2","3:for (int i = 0; i < n; i++) : i@3","3:for (int i = 0; i < n; i++) : n@1","4:i == 2 : i@3","5:total += i; : i@3","5:total += i; : total@2","8:save(total); : total@2"],"writes":["2:int total = 0; : total@2","3:for (int i = 0; i < n; i++) : i@3","5:total += i; : total@2","7:try : err@9"]},
  "cs.cs": {"vars":["parameter items@2","parameter limit@2","local total@3","local it@4","local err@11"],"steps":["statement 3:int total = 0;","loop 4:foreach (var it in items)","branch 5:it < 0","exit 5:continue;","branch 6:it > limit","exit 6:break;","statement 7:total += it;","branch 9:try","statement 10:Save(total);","statement 12:Log(err);","branch 14:total","exit 16:return -1;","statement 18:total = 2;","exit 19:break;","exit 21:return total;"],"flows":["10:Save(total); > 14:total [next]","12:Log(err); > 14:total [next]","14:total > 16:return -1; [case 0]","14:total > 18:total = 2; [default]","18:total = 2; > 19:break; [next]","19:break; > 21:return total; [exit]","3:int total = 0; > 4:foreach (var it in items) [next]","4:foreach (var it in items) > 5:it < 0 [body]","4:foreach (var it in items) > 9:try [exit]","5:continue; > 4:foreach (var it in items) [back]","5:it < 0 > 5:continue; [then]","5:it < 0 > 6:it > limit [else]","6:break; > 9:try [exit]","6:it > limit > 6:break; [then]","6:it > limit > 7:total += it; [else]","7:total += it; > 4:foreach (var it in items) [back]","9:try > 10:Save(total); [body]","9:try > 12:Log(err); [catch]","start > 3:int total = 0; [start]"],"reads":["10:Save(total); : total@3","12:Log(err); : err@11","14:total : total@3","21:return total; : total@3","4:foreach (var it in items) : items@2","5:it < 0 : it@4","6:it > limit : it@4","6:it > limit : limit@2","7:total += it; : it@4","7:total += it; : total@3"],"writes":["18:total = 2; : total@3","3:int total = 0; : total@3","4:foreach (var it in items) : it@4","7:total += it; : total@3","9:try : err@11"]},
  "go.go": {"vars":["parameter items@3","parameter limit@3","local total@4","local _@5","local it@5","local g@19"],"steps":["statement 4:total := 0","loop 5:for _, it := range items","branch 6:it < 0","exit 7:continue","branch 8:it > limit","exit 9:break","statement 11:total += it","branch 13:total","exit 15:return -1","statement 17:total = 2","statement 19:g := func(x int) int { return x + total }","exit 20:return g(total)"],"flows":["11:total += it > 5:for _, it := range items [back]","13:total > 15:return -1 [case 0]","13:total > 17:total = 2 [default]","17:total = 2 > 19:g := func(x int) int { return x + total } [next]","19:g := func(x int) int { return x + total } > 20:return g(total) [next]","4:total := 0 > 5:for _, it := range items [next]","5:for _, it := range items > 13:total [exit]","5:for _, it := range items > 6:it < 0 [body]","6:it < 0 > 7:continue [then]","6:it < 0 > 8:it > limit [else]","7:continue > 5:for _, it := range items [back]","8:it > limit > 11:total += it [else]","8:it > limit > 9:break [then]","9:break > 13:total [exit]","start > 4:total := 0 [start]"],"reads":["11:total += it : it@5","11:total += it : total@4","13:total : total@4","19:g := func(x int) int { return x + total } : total@4","20:return g(total) : g@19","20:return g(total) : total@4","5:for _, it := range items : items@3","6:it < 0 : it@5","8:it > limit : it@5","8:it > limit : limit@3"],"writes":["11:total += it : total@4","17:total = 2 : total@4","19:g := func(x int) int { return x + total } : g@19","4:total := 0 : total@4","5:for _, it := range items : _@5","5:for _, it := range items : it@5"]},
  "java.java": {"vars":["parameter items@2","parameter limit@2","local total@3","local it@4","local err@11","local r@14"],"steps":["statement 3:int total = 0;","loop 4:for (int it : items)","branch 5:it < 0","exit 5:continue;","branch 6:it > limit","exit 6:break;","statement 7:total += it;","branch 9:try","statement 10:save(total);","statement 12:log(err);","statement 14:Runnable r = () -> use(total);","exit 15:return total;"],"flows":["10:save(total); > 14:Runnable r = () -> use(total); [next]","12:log(err); > 14:Runnable r = () -> use(total); [next]","14:Runnable r = () -> use(total); > 15:return total; [next]","3:int total = 0; > 4:for (int it : items) [next]","4:for (int it : items) > 5:it < 0 [body]","4:for (int it : items) > 9:try [exit]","5:continue; > 4:for (int it : items) [back]","5:it < 0 > 5:continue; [then]","5:it < 0 > 6:it > limit [else]","6:break; > 9:try [exit]","6:it > limit > 6:break; [then]","6:it > limit > 7:total += it; [else]","7:total += it; > 4:for (int it : items) [back]","9:try > 10:save(total); [body]","9:try > 12:log(err); [catch]","start > 3:int total = 0; [start]"],"reads":["10:save(total); : total@3","12:log(err); : err@11","14:Runnable r = () -> use(total); : total@3","15:return total; : total@3","4:for (int it : items) : items@2","5:it < 0 : it@4","6:it > limit : it@4","6:it > limit : limit@2","7:total += it; : it@4","7:total += it; : total@3"],"writes":["14:Runnable r = () -> use(total); : r@14","3:int total = 0; : total@3","4:for (int it : items) : it@4","7:total += it; : total@3","9:try : err@11"]},
  "js.js": {"vars":["parameter items@1","parameter limit@1","local total@2","local it@3","local err@10","local g@13","local total@14"],"steps":["statement 2:let total = 0;","loop 3:for (const it of items)","branch 4:it < 0","exit 4:continue;","branch 5:it > limit","exit 5:break;","statement 6:total += it;","branch 8:try","statement 9:save(total);","statement 11:log(err);","statement 13:const g = (x) => x + total;","statement 14:let total = 5;","statement 14:use(total);","branch 15:total === 0","exit 15:return null;","exit 16:return g(total);"],"flows":["11:log(err); > 13:const g = (x) => x + total; [next]","13:const g = (x) => x + total; > 14:let total = 5; [next]","14:let total = 5; > 14:use(total); [next]","14:use(total); > 15:total === 0 [next]","15:total === 0 > 15:return null; [then]","15:total === 0 > 16:return g(total); [else]","2:let total = 0; > 3:for (const it of items) [next]","3:for (const it of items) > 4:it < 0 [body]","3:for (const it of items) > 8:try [exit]","4:continue; > 3:for (const it of items) [back]","4:it < 0 > 4:continue; [then]","4:it < 0 > 5:it > limit [else]","5:break; > 8:try [exit]","5:it > limit > 5:break; [then]","5:it > limit > 6:total += it; [else]","6:total += it; > 3:for (const it of items) [back]","8:try > 11:log(err); [catch]","8:try > 9:save(total); [body]","9:save(total); > 13:const g = (x) => x + total; [next]","start > 2:let total = 0; [start]"],"reads":["11:log(err); : err@10","13:const g = (x) => x + total; : total@2","14:use(total); : total@14","15:total === 0 : total@2","16:return g(total); : g@13","16:return g(total); : total@2","3:for (const it of items) : items@1","4:it < 0 : it@3","5:it > limit : it@3","5:it > limit : limit@1","6:total += it; : it@3","6:total += it; : total@2","9:save(total); : total@2"],"writes":["13:const g = (x) => x + total; : g@13","14:let total = 5; : total@14","2:let total = 0; : total@2","3:for (const it of items) : it@3","6:total += it; : total@2","8:try : err@10"]},
  "kt.kt": {"vars":["parameter items@1","parameter limit@1","local total@2","local it@3"],"steps":["statement 2:var total = 0","loop 3:for (it in items)","branch 4:it < 0","exit 5:continue","statement 7:total += it","branch 9:total","exit 10:return -1","statement 11:total = 2","exit 13:return total"],"flows":["11:total = 2 > 13:return total [next]","2:var total = 0 > 3:for (it in items) [next]","3:for (it in items) > 4:it < 0 [body]","3:for (it in items) > 9:total [exit]","4:it < 0 > 5:continue [then]","4:it < 0 > 7:total += it [else]","5:continue > 3:for (it in items) [back]","7:total += it > 3:for (it in items) [back]","9:total > 10:return -1 [case 0]","9:total > 11:total = 2 [else]","start > 2:var total = 0 [start]"],"reads":["13:return total : total@2","3:for (it in items) : items@1","4:it < 0 : it@3","7:total += it : it@3","7:total += it : total@2","9:total : total@2"],"writes":["11:total = 2 : total@2","2:var total = 0 : total@2","3:for (it in items) : it@3","7:total += it : total@2"]},
  "lua.lua": {"vars":["parameter items@1","parameter limit@1","local total@2","local i@3","local it@3"],"steps":["statement 2:local total = 0","loop 3:for i, it in ipairs(items) do","branch 4:it < 0","exit 5:goto continue","branch 6:it > limit","exit 7:break","statement 9:total = total + it","exit 13:return total"],"flows":["2:local total = 0 > 3:for i, it in ipairs(items) do [next]","3:for i, it in ipairs(items) do > 13:return total [exit]","3:for i, it in ipairs(items) do > 4:it < 0 [body]","4:it < 0 > 5:goto continue [then]","4:it < 0 > 6:it > limit [else]","6:it > limit > 7:break [then]","6:it > limit > 9:total = total + it [else]","7:break > 13:return total [exit]","9:total = total + it > 3:for i, it in ipairs(items) do [back]","start > 2:local total = 0 [start]"],"reads":["13:return total : total@2","4:it < 0 : it@3","6:it > limit : it@3","6:it > limit : limit@1","9:total = total + it : it@3","9:total = total + it : total@2"],"writes":["2:local total = 0 : total@2","3:for i, it in ipairs(items) do : i@3","3:for i, it in ipairs(items) do : it@3","9:total = total + it : total@2"]},
  "php.php": {"vars":["parameter $items@2","parameter $limit@2","local $total@3","local $it@4","local $err@15"],"steps":["statement 3:$total = 0;","loop 4:foreach ($items as $it)","branch 5:$it < 0","exit 6:continue;","branch 7:$it > $limit","exit 8:break;","statement 10:$total += $it;","branch 13:try","statement 14:save($total);","statement 16:log($err);","exit 18:return $total;"],"flows":["10:$total += $it; > 4:foreach ($items as $it) [back]","13:try > 14:save($total); [body]","13:try > 16:log($err); [catch]","14:save($total); > 18:return $total; [next]","16:log($err); > 18:return $total; [next]","3:$total = 0; > 4:foreach ($items as $it) [next]","4:foreach ($items as $it) > 13:try [exit]","4:foreach ($items as $it) > 5:$it < 0 [body]","5:$it < 0 > 6:continue; [then]","5:$it < 0 > 7:$it > $limit [else]","6:continue; > 4:foreach ($items as $it) [back]","7:$it > $limit > 10:$total += $it; [else]","7:$it > $limit > 8:break; [then]","8:break; > 13:try [exit]","start > 3:$total = 0; [start]"],"reads":["10:$total += $it; : $it@4","10:$total += $it; : $total@3","14:save($total); : $total@3","16:log($err); : $err@15","18:return $total; : $total@3","4:foreach ($items as $it) : $items@2","5:$it < 0 : $it@4","7:$it > $limit : $it@4","7:$it > $limit : $limit@2"],"writes":["10:$total += $it; : $total@3","13:try : $err@15","3:$total = 0; : $total@3","4:foreach ($items as $it) : $it@4"]},
  "py.py": {"vars":["parameter items@1","parameter limit@1","local total@2","local it@3","local err@11","local g@15","local squares@16"],"steps":["statement 2:total = 0","loop 3:for it in items:","branch 4:it < 0","exit 5:continue","branch 6:it > limit","exit 7:break","statement 8:total += it","branch 9:try","statement 10:save(total)","statement 12:log(err)","statement 14:done()","statement 15:g = lambda x: x + total","statement 16:squares = [total for total in items]","branch 17:total == 0","exit 18:return None","exit 19:return g(total)"],"flows":["10:save(total) > 14:done() [finally]","12:log(err) > 14:done() [finally]","14:done() > 15:g = lambda x: x + total [next]","15:g = lambda x: x + total > 16:squares = [total for total in items] [next]","16:squares = [total for total in items] > 17:total == 0 [next]","17:total == 0 > 18:return None [then]","17:total == 0 > 19:return g(total) [else]","2:total = 0 > 3:for it in items: [next]","3:for it in items: > 4:it < 0 [body]","3:for it in items: > 9:try [exit]","4:it < 0 > 5:continue [then]","4:it < 0 > 6:it > limit [else]","5:continue > 3:for it in items: [back]","6:it > limit > 7:break [then]","6:it > limit > 8:total += it [else]","7:break > 9:try [exit]","8:total += it > 3:for it in items: [back]","9:try > 10:save(total) [body]","9:try > 12:log(err) [catch]","start > 2:total = 0 [start]"],"reads":["10:save(total) : total@2","12:log(err) : err@11","15:g = lambda x: x + total : total@2","16:squares = [total for total in items] : items@1","17:total == 0 : total@2","19:return g(total) : g@15","19:return g(total) : total@2","3:for it in items: : items@1","4:it < 0 : it@3","6:it > limit : it@3","6:it > limit : limit@1","8:total += it : it@3","8:total += it : total@2"],"writes":["15:g = lambda x: x + total : g@15","16:squares = [total for total in items] : squares@16","2:total = 0 : total@2","3:for it in items: : it@3","8:total += it : total@2","9:try : err@11"]},
  "rb.rb": {"vars":["parameter items@1","parameter limit@1","local total@2","local err@16"],"steps":["statement 2:total = 0","statement 3:items.each do |it|","loop 7:while total > limit","statement 8:total -= 1","branch 10:total","exit 11:return nil","statement 12:total = 2","branch 14:try","statement 15:save(total)","statement 17:log(err)","statement 19:total"],"flows":["10:total > 11:return nil [case 0]","10:total > 12:total = 2 [else]","12:total = 2 > 14:try [next]","14:try > 15:save(total) [body]","14:try > 17:log(err) [catch]","15:save(total) > 19:total [next]","17:log(err) > 19:total [next]","2:total = 0 > 3:items.each do |it| [next]","3:items.each do |it| > 7:while total > limit [next]","7:while total > limit > 10:total [exit]","7:while total > limit > 8:total -= 1 [body]","8:total -= 1 > 7:while total > limit [back]","start > 2:total = 0 [start]"],"reads":["10:total : total@2","15:save(total) : total@2","17:log(err) : err@16","19:total : total@2","3:items.each do |it| : items@1","3:items.each do |it| : total@2","7:while total > limit : limit@1","7:while total > limit : total@2","8:total -= 1 : total@2"],"writes":["12:total = 2 : total@2","14:try : err@16","2:total = 0 : total@2","3:items.each do |it| : total@2","8:total -= 1 : total@2"]},
  "rs.rs": {"vars":["parameter items@1","parameter limit@1","local total@2","local it@3","local g@15"],"steps":["statement 2:let mut total = 0;","loop 3:for it in items","branch 4:*it < 0","exit 5:continue","branch 6:*it > limit","exit 7:break","statement 9:total += it;","branch 11:total","exit 12:return -1","statement 13:total = 2","statement 15:let g = |x: i32| x + total;","statement 16:g(total)"],"flows":["11:total > 12:return -1 [case 0]","11:total > 13:total = 2 [case _]","13:total = 2 > 15:let g = |x: i32| x + total; [next]","15:let g = |x: i32| x + total; > 16:g(total) [next]","2:let mut total = 0; > 3:for it in items [next]","3:for it in items > 11:total [exit]","3:for it in items > 4:*it < 0 [body]","4:*it < 0 > 5:continue [then]","4:*it < 0 > 6:*it > limit [else]","5:continue > 3:for it in items [back]","6:*it > limit > 7:break [then]","6:*it > limit > 9:total += it; [else]","7:break > 11:total [exit]","9:total += it; > 3:for it in items [back]","start > 2:let mut total = 0; [start]"],"reads":["11:total : total@2","15:let g = |x: i32| x + total; : total@2","16:g(total) : g@15","16:g(total) : total@2","3:for it in items : items@1","4:*it < 0 : it@3","6:*it > limit : it@3","6:*it > limit : limit@1","9:total += it; : it@3","9:total += it; : total@2"],"writes":["13:total = 2 : total@2","15:let g = |x: i32| x + total; : g@15","2:let mut total = 0; : total@2","3:for it in items : it@3","9:total += it; : total@2"]},
  "scala.scala": {"vars":["parameter items@2","parameter limit@2","local total@3","local it@4"],"steps":["statement 3:var total = 0","loop 4:for (it <- items)","branch 5:it < 0","statement 5:total += 1","statement 5:total += it","branch 7:total","exit 8:return -1","statement 9:total = 2","statement 11:total"],"flows":["3:var total = 0 > 4:for (it <- items) [next]","4:for (it <- items) > 5:it < 0 [body]","4:for (it <- items) > 7:total [exit]","5:it < 0 > 5:total += 1 [then]","5:it < 0 > 5:total += it [else]","5:total += 1 > 4:for (it <- items) [back]","5:total += it > 4:for (it <- items) [back]","7:total > 8:return -1 [case 0]","7:total > 9:total = 2 [default]","9:total = 2 > 11:total [next]","start > 3:var total = 0 [start]"],"reads":["11:total : total@3","4:for (it <- items) : items@2","5:it < 0 : it@4","5:total += 1 : total@3","5:total += it : it@4","5:total += it : total@3","7:total : total@3"],"writes":["3:var total = 0 : total@3","4:for (it <- items) : it@4","5:total += 1 : total@3","5:total += it : total@3","9:total = 2 : total@3"]},
  "sh.sh": {"vars":[],"steps":["statement 2:local total=0","loop 3:for it in \"$@\";","branch 4:[ \"$it\" = 0 ]","exit 5:continue","branch 6:[ \"$it\" = 9 ]","exit 7:break","statement 9:total=1","branch 12:\"$total\"","statement 13:echo one","statement 14:echo other","exit 16:return 0"],"flows":["12:\"$total\" > 13:echo one [case 1]","12:\"$total\" > 14:echo other [default]","13:echo one > 16:return 0 [next]","14:echo other > 16:return 0 [next]","2:local total=0 > 3:for it in \"$@\"; [next]","3:for it in \"$@\"; > 12:\"$total\" [exit]","3:for it in \"$@\"; > 4:[ \"$it\" = 0 ] [body]","4:[ \"$it\" = 0 ] > 5:continue [then]","4:[ \"$it\" = 0 ] > 6:[ \"$it\" = 9 ] [else]","5:continue > 3:for it in \"$@\"; [back]","6:[ \"$it\" = 9 ] > 7:break [then]","6:[ \"$it\" = 9 ] > 9:total=1 [else]","7:break > 12:\"$total\" [exit]","9:total=1 > 3:for it in \"$@\"; [back]","start > 2:local total=0 [start]"],"reads":[],"writes":[]},
  "ts.ts": {"vars":["parameter items@1","parameter limit@1","local total@2"],"steps":["statement 2:let total: number = 0;","loop 3:while (total < limit)","statement 4:total++;","branch 5:total > 10","exit 5:break;","branch 7:total","exit 9:return 1;","statement 11:total = 2;","exit 13:return total;"],"flows":["11:total = 2; > 13:return total; [next]","2:let total: number = 0; > 3:while (total < limit) [next]","3:while (total < limit) > 4:total++; [body]","3:while (total < limit) > 7:total [exit]","4:total++; > 5:total > 10 [next]","5:break; > 7:total [exit]","5:total > 10 > 3:while (total < limit) [back]","5:total > 10 > 5:break; [then]","7:total > 11:total = 2; [default]","7:total > 9:return 1; [case 1]","start > 2:let total: number = 0; [start]"],"reads":["13:return total; : total@2","3:while (total < limit) : limit@1","3:while (total < limit) : total@2","4:total++; : total@2","5:total > 10 : total@2","7:total : total@2"],"writes":["11:total = 2; : total@2","2:let total: number = 0; : total@2","4:total++; : total@2"]},
  "zig.zig": {"vars":["parameter items@1","parameter limit@1","local total@2","local it@3"],"steps":["statement 2:var total: i32 = 0;","loop 3:for (items) |it|","branch 4:it < 0","exit 4:continue","branch 4:it > limit","exit 4:break","statement 5:total += it;","branch 7:total","exit 8:return -1","statement 9:total = 2","exit 11:return total"],"flows":["2:var total: i32 = 0; > 3:for (items) |it| [next]","3:for (items) |it| > 4:it < 0 [body]","3:for (items) |it| > 7:total [exit]","4:break > 7:total [exit]","4:continue > 3:for (items) |it| [back]","4:it < 0 > 4:continue [then]","4:it < 0 > 4:it > limit [else]","4:it > limit > 4:break [then]","4:it > limit > 5:total += it; [else]","5:total += it; > 3:for (items) |it| [back]","7:total > 8:return -1 [case 0]","7:total > 9:total = 2 [else]","9:total = 2 > 11:return total [next]","start > 2:var total: i32 = 0; [start]"],"reads":["11:return total : total@2","3:for (items) |it| : items@1","4:it < 0 : it@3","4:it > limit : it@3","4:it > limit : limit@1","5:total += it; : it@3","5:total += it; : total@2","7:total : total@2"],"writes":["2:var total: i32 = 0; : total@2","3:for (items) |it| : it@3","5:total += it; : total@2","9:total = 2 : total@2"]},
};

let fx: { store: GraphStore; root: string; indexFile: string };
beforeAll(async () => { const r = await indexFixture("f60_level3"); fx = { store: r.store, root: r.root, indexFile: r.indexFile }; });
afterAll(() => fx.store.close());

function sigOf(v: NonNullable<Awaited<ReturnType<typeof level3Slice>>>, unitId: string): Sig {
  const by = new Map(v.nodes.map((n) => [n.id, n]));
  const key = (id: string) => { if (id === unitId) return "start"; const n = by.get(id)!; return n.kind === "parameter" || n.kind === "local" ? `${n.name}@${n.anchor!.startLine}` : `${n.anchor!.startLine}:${n.name}`; };
  return {
    vars: v.nodes.filter((n) => n.kind === "parameter" || n.kind === "local").map((n) => `${n.kind} ${n.name}@${n.anchor!.startLine}`),
    steps: v.nodes.filter((n) => n.kind !== "parameter" && n.kind !== "local").map((n) => `${n.kind} ${n.anchor!.startLine}:${n.name}`),
    flows: v.edges.filter((e) => e.kind === "flows_to").map((e) => `${key(e.sourceId)} > ${key(e.targetId!)} [${e.meta?.label}]`).sort(),
    reads: v.edges.filter((e) => e.kind === "reads_local").map((e) => `${key(e.sourceId)} : ${key(e.targetId!)}`).sort(),
    writes: v.edges.filter((e) => e.kind === "writes_local").map((e) => `${key(e.sourceId)} : ${key(e.targetId!)}`).sort(),
  };
}
const unitOf = (file: string): GraphNode => fx.store.findNodes({ path: file }).find((n) => (n.kind === "function" || n.kind === "method") && (n.name === "f" || n.name === "F"))!;

describe("Level 3: the inside of one function, per language", () => {
  for (const [file, want] of Object.entries(EXPECTED)) {
    it(`${file}: parameters, locals, steps, flows and reads/writes`, async () => {
      const u = unitOf(file);
      const v = (await level3Slice(fx.store, fx.root, u.id))!;
      expect(v.level).toBe(3);
      expect(sigOf(v, u.id)).toEqual(want);
      // every Level-3 node is a child of the unit and anchored inside it; every Level-3 edge is certain syntax
      for (const n of v.nodes) { expect(n.parentId).toBe(u.id); expect(n.anchor!.startLine).toBeGreaterThanOrEqual(u.anchor!.startLine); expect(n.anchor!.endLine).toBeLessThanOrEqual(u.anchor!.endLine); }
      for (const e of v.edges) { expect(e.confidence).toBe("certain"); expect(e.authority).toBe("static-syntax"); }
    });
  }

  it("the essential shapes, stated directly (Python): elif chain, back edges, try arms, comprehension and lambda scopes", () => {
    const p = EXPECTED["py.py"]!;
    expect(p.flows).toEqual(expect.arrayContaining(["3:for it in items: > 4:it < 0 [body]", "4:it < 0 > 5:continue [then]", "4:it < 0 > 6:it > limit [else]", "5:continue > 3:for it in items: [back]", "7:break > 9:try [exit]", "9:try > 12:log(err) [catch]"]));
    // the comprehension's own `total` is not the function's local: that step reads `items` only
    expect(p.reads.filter((r) => r.startsWith("16:squares"))).toEqual(["16:squares = [total for total in items] : items@1"]);
    // the lambda is one statement, and it captures `total`
    expect(p.reads).toContain("15:g = lambda x: x + total : total@2");
    expect(p.steps.some((s) => s.includes("x + total") && !s.startsWith("statement 15"))).toBe(false);
  });

  it("calls are attributed to the step on their line, including calls inside a nested lambda", async () => {
    const u = unitOf("java.java");
    const v = (await level3Slice(fx.store, fx.root, u.id))!;
    const callsOf = (vv: typeof v, label: string) => vv.steps[vv.nodes.find((n) => n.name === label)!.id]!.calls.map((c) => c.rawTarget);
    expect(callsOf(v, "save(total);")).toEqual(["save"]);
    expect(callsOf(v, "Runnable r = () -> use(total);")).toEqual(["use"]);
    // two steps on one line: the call goes to the step whose text names the callee
    const vj = (await level3Slice(fx.store, fx.root, unitOf("js.js").id))!;
    expect(callsOf(vj, "use(total);")).toEqual(["use"]);
    expect(callsOf(vj, "let total = 5;")).toEqual([]);
  });

  it("recursion: direct and indirect (cycle of calls), and none", async () => {
    const id = (q: string) => fx.store.findNodes({ path: "rec.py", qualifiedName: q })[0]!.id;
    expect(recursionOf(fx.store, id("fact"))).toBe("direct");
    expect(recursionOf(fx.store, id("even"))).toBe("indirect");
    expect(recursionOf(fx.store, id("odd"))).toBe("indirect");
    expect(recursionOf(fx.store, id("plain"))).toBeNull();
    expect((await level3Slice(fx.store, fx.root, id("fact")))!.focus.meta?.recursive).toBe("direct");
  });

  it("module code is charted; a node that has no inside is refused", async () => {
    const mod = fx.store.findNodes({ path: "sh.sh", kind: "module_code" })[0] ?? fx.store.findNodes({ kind: "module_code" })[0];
    if (mod) expect((await level3Slice(fx.store, fx.root, mod.id))!.level).toBe(3);
    expect(await level3Slice(fx.store, fx.root, fx.store.fileNode("rec.py")!.id)).toBeNull();
  });
});

describe("Level 3 rows stay out of Levels 1 and 2", () => {
  it("never appear in counts, find, impact, node detail, file and symbol slices", async () => {
    const before = { nodes: fx.store.countNodes(), edges: fx.store.countEdges() };
    for (const f of Object.keys(EXPECTED)) await level3Slice(fx.store, fx.root, unitOf(f).id);
    const l3 = (fx.store.db.prepare(`SELECT count(*) c FROM nodes WHERE kind IN (${LEVEL3_NODE_KINDS.map((k) => `'${k}'`).join(",")})`).get() as { c: number }).c;
    expect(l3).toBeGreaterThan(100);
    expect({ nodes: fx.store.countNodes(), edges: fx.store.countEdges() }).toEqual(before);
    const kinds = new Set<string>([...LEVEL3_NODE_KINDS]);
    expect(findSymbol(fx.store, "total").filter((n) => kinds.has(n.kind))).toEqual([]);
    expect(fx.store.findNodes({ name: "total" }).filter((n) => kinds.has(n.kind))).toEqual([]);
    const u = unitOf("py.py");
    const imp = impactReport(fx.store, u.id, "forward", 12)!; if ("refused" in imp) throw new Error("refused");
    expect(imp.hops.filter((h) => kinds.has(h.node.kind))).toEqual([]);
    const d = (await nodeDetail(fx.store, fx.root, u.id))!;
    expect(d.children.filter((c) => kinds.has(c.kind))).toEqual([]);
    expect(d.outgoing.filter((o) => (LEVEL3_EDGE_KINDS as readonly string[]).includes(o.edge.kind))).toEqual([]);
    for (const scope of ["overview", "symbols"] as const) { const s = graphSlice(fx.store, { scope })!; expect(s.nodes.kind.filter((k: string) => kinds.has(k))).toEqual([]); }
    const file = graphSlice(fx.store, { scope: "file", focus: "py.py" })!;
    expect(file.nodes.kind.filter((k: string) => kinds.has(k))).toEqual([]);
  });
});

describe("Level 3 cache and API", () => {
  it("is cached by content hash and recomputed after the file changes and is re-indexed", async () => {
    const r = await indexFixture("f60_level3");
    const unit = (s: GraphStore) => s.findNodes({ path: "py.py" }).find((n) => n.name === "f")!;
    const first = (await level3Slice(r.store, r.root, unit(r.store).id))!;
    expect(r.store.ensureLevel3(unit(r.store), () => { throw new Error("must not recompute"); }).cached).toBe(true);
    const text = await fs.readFile(path.join(r.root, "py.py"), "utf8");
    await fs.writeFile(path.join(r.root, "py.py"), text.replace("    total = 0\n", "    total = 0\n    extra = total\n"));
    r.store.close();
    await indexWorkspace(r.root, { indexFile: r.indexFile });
    const s2 = await GraphStore.open(r.indexFile);
    try {
      const after = (await level3Slice(s2, r.root, unit(s2).id))!;
      expect(after.nodes.some((n) => n.name === "extra = total")).toBe(true);
      expect(after.nodes.length).toBe(first.nodes.length + 2); // one statement, one local
      expect(after.nodes.filter((n) => n.name === "total = 0").length).toBe(1); // the old rows are gone
    } finally { s2.close(); }
  });

  it("the viewer API answers view?level=3&focus=", async () => {
    const r = await indexFixture("f60_level3");
    const id = r.store.findNodes({ path: "go.go" }).find((n) => n.name === "f")!.id;
    r.store.close();
    await indexWorkspace(r.root, { reset: true }); // the viewer server opens the index at its default place
    const q: Record<string, string> = { level: "3", focus: id };
    const res = await viewerApi(r.root, "view", (k) => q[k], null) as { level: number; nodes: unknown[]; steps: Record<string, unknown> };
    expect(res.level).toBe(3);
    expect(res.nodes.length).toBeGreaterThan(10);
    expect(Object.keys(res.steps).length).toBeGreaterThan(5);
  });

  it("caps a huge unit at the node limit and says so; a 300-line function is fast, then cached", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "skein-l3cap-"));
    const ws = path.join(dir, "w"); await fs.mkdir(ws);
    const big = ["def big(n):"]; for (let i = 0; i < 2200; i++) big.push(`    x${i % 50} = n + ${i}`);
    const mid = ["def mid(n):", "    t = 0"]; for (let i = 0; i < 100; i++) mid.push(`    if n > ${i}:`, `        t += ${i}`, `    n -= 1`);
    mid.push("    return t");
    await fs.writeFile(path.join(ws, "big.py"), big.join("\n") + "\n" + mid.join("\n") + "\n");
    await indexWorkspace(ws, { reset: true, indexFile: path.join(dir, "i.db") });
    const s = await GraphStore.open(path.join(dir, "i.db"));
    try {
      const vb = (await level3Slice(s, ws, s.findNodes({ name: "big" })[0]!.id))!;
      expect(vb.nodes.length).toBeLessThanOrEqual(LEVEL3_MAX_NODES);
      expect(vb.coverage.status).toBe("partial");
      expect(vb.coverage.limitations.join(" ")).toMatch(/truncated|only the first/);
      const m = s.findNodes({ name: "mid" })[0]!;
      expect(m.anchor!.endLine - m.anchor!.startLine).toBeGreaterThanOrEqual(300);
      const t0 = performance.now(); const vm = (await level3Slice(s, ws, m.id))!; const cold = performance.now() - t0;
      expect(vm.nodes.filter((n) => n.kind === "branch").length).toBe(100);
      expect(cold).toBeLessThan(1000); // target ~100 ms; generous here because the test machine is shared
      expect(s.ensureLevel3(m, () => { throw new Error("must not recompute"); }).cached).toBe(true);
    } finally { s.close(); }
  });
});

import json
import sys

keys = set("current hasTools settled maintenance afterTurn commit background calls starts mode stage host rows postTool hasHost deadlineSec n afterTool elapsedMs nonempty normal progress active deadlineFixed atDeadline cancelled latencyMs callerStillLive summaries answers tools returned status tag correctVersion compaction".split())
names = set("closed codex assembling other-request stop outer tool reply assemble assembled openclaw-embedded summary-request answer-request summary-finished summary-rejected summary-connection-closed settled pass release plugin-event error ok timeout aborted completed execution_deadline semantic_stall none bootstrap missing disabled unavailable skipped lock backoff failed denied".split())
names.update(("transcript delta","assembly pressure","foreground compaction","no candidate","not found","no canonical reduction"))
modes = set()
for line in sys.stdin:
    if "✓" in line:
        for case in ("runner stops before the inbox write", "runner stops after the inbox write", "queued webhook after a transcript hook", "stops before the first prompt reader"):
            if case in line:
                print("Runner passed", case)
    if line.startswith("TRACE239267 "):
        try:
            fields = json.loads(line.split(" ",1)[1])
            clean = {k:v for k,v in fields.items() if k in keys and (isinstance(v,(bool,int)) or (isinstance(v,str) and v in names))}
            print("Trace", json.dumps(clean))
            if clean.get("stage") == "pass":
                modes.add(clean.get("mode"))
        except (ValueError,AttributeError):
            pass
    else:
        for marker in ("[test] starting","[vitest-workers] prepared","gateway.server-start-import starting","Cannot find module","Cannot find package","Failed to resolve import","ERR_MODULE_NOT_FOUND","EACCES","ERR_PACKAGE_PATH_NOT_EXPORTED","ENOTFOUND","ENOENT","ERR_PNPM","TypeError","ReferenceError","AssertionError","SyntaxError","no pending summary","proof deadline","Test timed out","failed to load config","not a git repository","out of memory","[test] FAILED","[test] passed"):
            if marker in line:
                print("Runner", marker)
                break
if modes != {"stop","outer","tool","reply","codex"}:
    sys.exit("Some scenarios did not complete")

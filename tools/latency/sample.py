import json, psutil, sys, threading, time
root=psutil.Process(int(sys.argv[1]))
def measure():
    costs={}
    peak=0
    while not done.is_set():
        total=0
        try:
            tree=[root]+root.children(recursive=True)
        except psutil.Error: break
        for p in tree:
            try:
                cpu=p.cpu_times()
                costs[p.pid]=cpu.user+cpu.system
                total+=p.memory_info().rss
            except psutil.Error: pass
        peak=max(peak,total)
        done.wait(.055)
    print(json.dumps(dict(cpu=round(sum(costs.values())-base,3),rss=round(peak/1048576))),flush=True)
print('ready',flush=True)
for line in sys.stdin:
    if line.strip()=='start':
        c=root.cpu_times()
        base=c.user+c.system
        done=threading.Event()
        t=threading.Thread(target=measure)
        t.start()
    else:
        done.set()
        t.join()

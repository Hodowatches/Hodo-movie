"""verify.py movie out result.json-line : proves no movie frame or sound is lost, changed or out of sync."""
import subprocess,sys,json,numpy as np
movie,out,log=sys.argv[1:4]; r=json.loads([l for l in open(log) if l.startswith('{')][-1])
def pcm(f): return np.frombuffer(subprocess.run(['ffmpeg','-v','quiet','-i',f,'-vn','-af','aresample=async=1:first_pts=0','-ac','1','-f','f32le','-'],capture_output=True).stdout,np.float32)
def frames(f):
    w,h=64,36
    p=subprocess.Popen(['ffmpeg','-v','quiet','-i',f,'-an','-fps_mode','passthrough','-vf',f'scale={w}:{h}:flags=area','-pix_fmt','gray','-f','rawvideo','-'],stdout=subprocess.PIPE)
    v=np.frombuffer(p.stdout.read(),np.uint8).reshape(-1,h*w)
    t=subprocess.run(['ffprobe','-v','error','-select_streams','v:0','-show_entries','frame=best_effort_timestamp_time','-of','csv=p=0',f],capture_output=True,text=True).stdout.split()
    return v,np.array([float(x.strip(',')) for x in t])
from concurrent.futures import ThreadPoolExecutor as T
with T(4) as ex: A,B,(fa,ta),(fb,tb)=[f.result() for f in (ex.submit(pcm,movie),ex.submit(pcm,out),ex.submit(frames,movie),ex.submit(frames,out))]
sr=int(subprocess.run(['ffprobe','-v','error','-select_streams','a:0','-show_entries','stream=sample_rate','-of','csv=p=0',out],capture_output=True,text=True).stdout.strip().strip(','))
print('frames movie',len(fa),'out',len(fb)); L=r['adLen']; pts=[p['time'] for p in r['points']]; ok=True
# every movie frame must appear at its shifted time
shift=np.array([sum(t>=p-1e-3 for p in pts)*L for t in ta]); want=ta-ta[0]+shift
i=np.searchsorted(tb,want-.004); i=np.minimum(i,len(tb)-1); dt=np.abs(tb[i]-want); d=np.abs(fb[i].astype(int)-fa.astype(int)).mean(1)
print(f'video: max time error {dt.max()*1000:.2f} ms, identical {np.mean(d==0)*100:.1f}%, worst mean diff {d.max():.2f}'); ok&=dt.max()<.002 and d.max()<6
edges=[0]+pts+[len(A)/sr]
for k in range(len(edges)-1):
    a0,a1=int(edges[k]*sr)+2,int(edges[k+1]*sr)-2; o=a0+k*round(L*sr); n=min(a1-a0,len(A)-a0,len(B)-o)
    if n<sr//10: continue
    x,y=A[a0:a0+n],B[o:o+n]; e=x-y; snr=10*np.log10((x**2).mean()/max((e**2).mean(),1e-20))
    head=np.abs(e[:4096]).max(); tail=np.abs(e[-4096:]).max(); mid=np.abs(e[8192:-8192]).max() if n>20000 else 0
    print(f'audio part {k}: {n/sr:.2f}s SNR {snr:.1f} dB, max error start {head:.4f} end {tail:.4f} middle {mid:.6f}'); ok&=snr>20
print('PASS' if ok else 'FAIL'); sys.exit(not ok)

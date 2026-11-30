"""Import pinned community artwork and derive the eight workbench state previews.
Run with Pillow and imageio-ffmpeg installed. No client/private audio is imported.
"""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import hashlib, io, json, subprocess, urllib.request
from PIL import Image
import imageio_ffmpeg

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / 'applications/workbench/assets/characters'
MODEL_SHA = 'd5bbb27c79e5c08e8b8ab44d4023cd35a67418e2'
MODEL_REPO = 'fywdy/chatgpt-chibi-pets'
STATES = ['idle', 'listening', 'thinking', 'working', 'speaking', 'done', 'error', 'rest']
WHALE = ['idle', 'a-c2d68dc892ec', 'a-119643dbc33b', 'a-fdfe67146856', 'a-c4f9fb775fc2', 'a-27eea788c037', 'a-e2f75af4e38e', 'a-cf54999a72f4']
SOURCES = []

def download(repo, sha, file, target):
    url = f'https://raw.githubusercontent.com/{repo}/{sha}/{file}'
    data = urllib.request.urlopen(url, timeout=60).read()
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    SOURCES.append(dict(file=str(target.relative_to(OUT)), url=url, sha256=hashlib.sha256(data).hexdigest()))
    return data

def animate(frames, target, durations):
    frames[0].save(target, 'WEBP', save_all=True, append_images=frames[1:], duration=durations, loop=0, lossless=True)

# Overrides select intact source animations; never stretch pixels to repair anatomy.
def model_girl(item):
    key, source = item
    folder = OUT / key
    folder.mkdir(parents=True, exist_ok=True)
    download(MODEL_REPO, MODEL_SHA, f'{source}/README.md', folder / 'UPSTREAM.md')
    defaults = dict(zip(STATES[:-1], ['idle', 'waiting', 'review', 'running', 'waving', 'jumping', 'failed']))
    defaults.update(item.get('animationSources', {}))
    for state, upstream_state in defaults.items():
        if not upstream_state:
            (folder / (state + '.webp')).unlink(missing_ok=True)
            continue
        raw = download(MODEL_REPO, MODEL_SHA, f'{source}/qa/previews/{upstream_state}.webp', folder / (state + '.webp'))
        image = Image.open(io.BytesIO(raw))
        assert image.n_frames > 1, f'{source}/{upstream_state} must be animated'
        if state == 'idle':
            # Neutral standing frames must not inherit the upstream flattened Claude row.
            for frame in range(image.n_frames):
                image.seek(frame)
                bounds = image.convert('RGBA').getchannel('A').getbbox()
                assert bounds and (bounds[3] - bounds[1]) / (bounds[2] - bounds[0]) > 0.85, f'{source}: flattened idle frame {frame}'
            image.seek(0)
            image.convert('RGBA').save(folder / 'avatar.png')
    # These published sheets do not contain a sleep animation; use the avatar.
    print('Imported', key, flush=True)

if __name__ == '__main__':
    OUT.mkdir(parents=True, exist_ok=True)
    for source, target in [('LICENSE', 'MODEL-ART-LICENSE.txt'), ('LICENSE-MIT', 'MODEL-CODE-LICENSE.txt'), ('NOTICE.md', 'MODEL-NOTICE.md')]:
        download(MODEL_REPO, MODEL_SHA, source, OUT / target)
    entries = json.loads((OUT / 'catalog.json').read_text())
    with ThreadPoolExecutor(max_workers=4) as pool:
        list(pool.map(model_girl, [(item['id'], item['upstreamId']) for item in entries if item.get('upstreamId')]))
    # Decode existing RGB+alpha MP4 into compact transparent web previews; no new art.
    folder=OUT/'whale'; folder.mkdir(exist_ok=True)
    for state, aid in zip(STATES, WHALE):
        video=ROOT/f'applications/call-phone-uni/resources/mobile-pet/packages/whale/video/{aid}.mp4'
        graph='[0:v]split[c][a];[c]crop=640:640:0:0[rgb];[a]crop=640:640:640:0,format=gray[alpha];[rgb][alpha]alphamerge,scale=256:256,fps=10,format=rgba'
        data=subprocess.run([imageio_ffmpeg.get_ffmpeg_exe(),'-v','error','-i',str(video),'-filter_complex',graph,'-f','rawvideo','pipe:1'],check=True,stdout=subprocess.PIPE).stdout
        size=256*256*4
        frames=[Image.frombytes('RGBA',(256,256),data[i:i+size]) for i in range(0,len(data),size)]
        animate(frames,folder/(state+'.webp'),100)
        if state=='idle': frames[0].save(folder/'avatar.png')
    # Existing elf sheets use six 256px frames per row.
    folder=OUT/'elf'; folder.mkdir(exist_ok=True)
    for state, sheet, row in [('idle','emotions-a',0),('listening','actions',1),('thinking','emotions-b',3),('working','emotions-b',3),('speaking','actions',0),('done','actions',2),('error','emotions-a',3),('rest','emotions-b',2)]:
        atlas=Image.open(ROOT/f'_reference/mobile-pet-archive/elf-v3/assets/elf-{sheet}-v3.png').convert('RGBA')
        frames=[atlas.crop((i*256,row*256,(i+1)*256,(row+1)*256)) for i in range(6)]
        animate(frames,folder/(state+'.webp'),[2480,80,120,80,120,960] if state=='idle' else 200)
        if state=='idle': frames[0].save(folder/'avatar.png')
    # Pin every publicly downloaded preview and retain its original hash.
    (OUT/'sources.json').write_text(json.dumps(sorted(SOURCES,key=lambda x:x['file']),ensure_ascii=False,indent=2)+'\n')

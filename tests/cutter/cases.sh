#!/bin/bash
# Odd inputs: runs each through the real engine and checks every movie frame and the movie's sound.
T=$(cd "$(dirname "$0")"; pwd); cd "$1"; F="ffmpeg -v error -y"; mkdir -p c
src="-f lavfi -i testsrc2=s=640x360:r=30:d=40 -f lavfi -i aevalsrc=0.3*sin(2*PI*(300+20*t)*t):s=48000:d=40"
mk(){ [ -f c/$1.mp4 ] || $F "${@:2}" c/$1.mp4; }
S=($src); X=(-c:v libx264 -preset veryfast -pix_fmt yuv420p)
mk noaudio "${S[@]}" "${X[@]}" -an
mk vp9 "${S[@]}" -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -b:v 2M -c:a aac
mk mp3 "${S[@]}" "${X[@]}" -c:a libmp3lame
mk opengop "${S[@]}" "${X[@]}" -x264-params open-gop=1:keyint=60 -c:a aac
mk hi10 "${S[@]}" -c:v libx264 -preset veryfast -pix_fmt yuv420p10le -c:a aac
mk interl "${S[@]}" "${X[@]}" -flags +ildct+ilme -x264-params tff=1 -c:a aac
[ -f c/rot.mp4 ] || { mk rot0 "${S[@]}" "${X[@]}" -c:a aac; $F -display_rotation 90 -i c/rot0.mp4 -c copy c/rot.mp4; }
[ -f c/delay.mp4 ] || $F -i c/rot0.mp4 -itsoffset 0.7 -i c/rot0.mp4 -map 0:v -map 1:a -c copy c/delay.mp4
[ -f c/shorta.mp4 ] || { $F -i c/rot0.mp4 -vn -t 12 -c copy c/sa.m4a; $F -i c/rot0.mp4 -i c/sa.m4a -map 0:v -map 1:a -c copy c/shorta.mp4; }
[ -f c/adsil.mp4 ] || $F -i ad.mp4 -an -c copy c/adsil.mp4
one(){ m=$1; a=$2; t=$3; n=$4; node $T/engine.js $m $a $t c/out_$n.mp4 "${5:-{\}}" ${6:-blob} >c/$n.log 2>&1 && python3 $T/verify.py $m c/out_$n.mp4 c/$n.log >c/$n.v 2>&1; echo "=== $n"; cut -c1-420 c/$n.log; cat c/$n.v; }
export -f one; export T
printf "%s\n" "real.mp4 ad.mp4 33.3,200 real" "dub.mp4 ad.mp4 10.4,25 dub" "c/noaudio.mp4 ad.mp4 10.3 noaudio" "c/vp9.mp4 ad.mp4 10.3,40 vp9 {} disk" "c/mp3.mp4 ad.mp4 10.3 mp3" "c/opengop.mp4 ad.mp4 10.3 opengop" "c/hi10.mp4 ad.mp4 10.3 hi10" "c/interl.mp4 ad.mp4 10.3 interl" "c/rot.mp4 ad.mp4 10.3 rot" "c/delay.mp4 ad.mp4 0,10.3 delay" "c/shorta.mp4 ad.mp4 10.3,25 shorta" "movie.mp4 c/adsil.mp4 50 adsil" | grep -E "${2:-.}" | xargs -P3 -L1 bash -c 'rm -f c/$3.v; one "$@"' _ 

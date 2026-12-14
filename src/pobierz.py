import os, subprocess, librosa
from piano_transcription_inference import PianoTranscription, sample_rate

video_ids = [
    "85hK6LuiXoU",
    "Bnzhtwxb0Uk",
    "7Iy72a0Kt0o",
    "G7DRWhDwO2A",
    "9rQIzDnBNOI",
    "piUiTPeOUYk",
    "X8-XdCVSex8",
    "q8v_DE7TBf4",
    "7I-ZmRTJlbk",
]

os.makedirs("my_clips", exist_ok=True)
transcriptor = PianoTranscription(device="cuda")

for idx, vid in enumerate(video_ids, 1):
    url = "https:" + chr(47) + chr(47) + "youtu.be" + chr(47) + vid
    mp4_path = f"my_clips/{idx:02d}.mp4"
    mid_path = f"my_clips/{idx:02d}.mid"
    
    if not os.path.exists(mp4_path):
        print(f"[{idx}/{len(video_ids)}] Pobieram {url}...")
        subprocess.run([
            "yt-dlp", "-f", "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]",
            "--merge-output-format", "mp4", "-o", mp4_path, url
        ], check=True)
    
    if not os.path.exists(mid_path):
        print(f"[{idx}/{len(video_ids)}] Transkrybuje MIDI na GPU...")
        audio, _ = librosa.load(mp4_path, sr=sample_rate, mono=True)
        transcriptor.transcribe(audio, mid_path)

print("Gotowe! Mozesz odpalic video_to_pig.py --folder my_clips")

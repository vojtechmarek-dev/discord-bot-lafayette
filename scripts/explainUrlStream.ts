import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import { FFmpeg, FFMPEG_ARGS_STRING, type Track } from 'discord-player';

/**
 * Says why a URL-streamed track produced no audio.
 *
 * discord-player runs FFmpeg with `-loglevel 0`, so when FFmpeg cannot read a
 * stream URL the track ends in silence and nothing says why. This resolves the
 * URL again and has the same binary read 3 s of it with the same arguments, at
 * error level, so the failure names its cause: an HTTP status from the CDN, a
 * DNS failure, a demuxer error.
 */
export async function explainUrlStream(track: Track): Promise<string> {
    const streamable = await track.extractor?.stream(track);
    if (typeof streamable !== 'string') {
        if (streamable instanceof Readable) {
            streamable.destroy();
        }
        return 'not a URL stream, so FFmpeg was not reading the network';
    }

    const args = FFMPEG_ARGS_STRING(streamable);
    const level = args.indexOf('-loglevel');
    if (level === -1) {
        args.unshift('-loglevel', 'error');
    } else {
        args[level + 1] = 'error';
    }
    const { command } = FFmpeg.resolve();

    const { exit, stderr } = await new Promise<{ exit: string; stderr: string }>((resolve) => {
        const child = spawn(command, [...args, '-t', '3', 'pipe:1'], {
            stdio: ['ignore', 'ignore', 'pipe'],
            timeout: 30_000,
        });
        let output = '';
        child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
        child.on('error', (error) => resolve({ exit: error.message, stderr: output }));
        child.on('close', (code, signal) => resolve({ exit: String(code ?? signal), stderr: output }));
    });

    // Signed media URLs are noise in a log: keep the host and path.
    const said = stderr.replace(/\?\S*/g, '?…').trim().split('\n').slice(0, 3).join(' | ');
    return `ffmpeg (${command}) read the URL itself: exit ${exit}, ${said || 'no errors'}`;
}

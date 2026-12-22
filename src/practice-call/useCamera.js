import { useCallback, useEffect, useRef, useState } from 'react';

/** The candidate's own camera preview: video only, released when it is turned off or the call screen goes. */
export function useCamera() {
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraError, setCameraError] = useState(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const stopCamera = useCallback(() => {
    try { streamRef.current?.getTracks?.().forEach(track => track.stop?.()); } catch { /* tracks already ended */ }
    streamRef.current = null;
    if (videoRef.current) { try { videoRef.current.srcObject = null; } catch { /* element detached */ } }
  }, []);
  // A camera permission prompt can outlast this screen (the call ends while it
  // is open) or a second click; a stream that arrives then must be released.
  const mountedRef = useRef(true);
  const cameraRequestRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; cameraRequestRef.current += 1; stopCamera(); };
  }, [stopCamera]);
  // The <video> only exists while the camera is on, so attach the stream once
  // the element mounts rather than before the re-render.
  useEffect(() => {
    if (!cameraOn || !streamRef.current || !videoRef.current) return;
    try { videoRef.current.srcObject = streamRef.current; } catch { /* element detached */ }
  }, [cameraOn]);

  const toggleCamera = async () => {
    if (cameraOn) { stopCamera(); setCameraOn(false); return; }
    const getUserMedia = typeof navigator !== 'undefined' ? navigator.mediaDevices?.getUserMedia : null;
    if (typeof getUserMedia !== 'function') { setCameraError('Camera is unavailable in this window.'); return; }
    const request = cameraRequestRef.current + 1;
    cameraRequestRef.current = request;
    const current = () => mountedRef.current && cameraRequestRef.current === request;
    try {
      // Video only: the call microphone never goes through getUserMedia.
      const stream = await getUserMedia.call(navigator.mediaDevices, { video: true });
      if (!current()) {
        try { stream?.getTracks?.().forEach(track => track.stop?.()); } catch { /* tracks already ended */ }
        return;
      }
      stopCamera();
      streamRef.current = stream;
      setCameraOn(true); setCameraError(null);
    } catch { if (current()) setCameraError('Camera permission was denied. The call continues without video.'); }
  };
  return { cameraOn, cameraError, videoRef, toggleCamera, stopCamera };
}

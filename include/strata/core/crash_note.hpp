#pragma once
// What the engine was doing when it crashed.
//
// A SIGSEGV inside the CUDA driver says nothing about the cause: the driver only tells you
// that it dereferenced a pointer into an unmapped page.  The operation that was running is
// the useful half, so the paths that touch the engine's big host buffers (the conversation
// cache's prefetch, the park's snapshot save, the restore, the copy into a slot) say what
// they are doing here, and the fault handler prints the line with the backtrace.
//
// The note is a diagnostic: a torn read costs a garbled line, never a crash.
#include <atomic>
#include <cstdarg>
#include <cstdio>

namespace strata::core {

inline char* crash_note_buffer() {
    static char slot[512] = {0};
    return slot;
}

/// Say what is happening (a short line, no newline).  Cheap enough for a hot path.
inline void crash_note(const char* fmt, ...) {
    char* slot = crash_note_buffer();
    va_list ap;
    va_start(ap, fmt);
    std::vsnprintf(slot, 512, fmt, ap);
    va_end(ap);
    std::atomic_thread_fence(std::memory_order_release);
}

/// The last note ("" when nothing said anything).
inline const char* crash_note_text() {
    std::atomic_thread_fence(std::memory_order_acquire);
    return crash_note_buffer();
}

}  // namespace strata::core

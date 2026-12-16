//! The programs the app starts beside its terminals, the same way on every system: with no console window on Windows,
//! asked whether they still run, and ended with everything they started.

use std::process::Command;

/// The flag that starts a console program with no console window (`CREATE_NO_WINDOW`).
#[cfg(windows)]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Starts a console program with no console window. The installed app is a windowed program without a console of its
/// own, so Windows gives every console program it starts (the `shoal` command, Node.js, git, the kernel, a client
/// asked for its version, some of them every few seconds) a console of its own, shown as a window for as long as the
/// program runs. With this the program gets a console that has no window, and so does whatever it starts in turn.
/// Nothing changes on macOS and Linux.
pub fn no_window(command: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// [`no_window`], for tokio's commands.
pub fn no_window_async(command: &mut tokio::process::Command) -> &mut tokio::process::Command {
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

/// Whether a process with this id runs now. One that runs but may not be looked at (another user's) runs. An id is
/// reused once its process has ended, so a yes is never proof that it is the same process.
pub fn alive(pid: u32) -> bool {
    // No process has this id. It is not merely absent on Unix: kill(0, …) asks about the caller's whole process group,
    // which this process is in, so an unguarded 0 would answer yes for as long as the caller lives.
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        let Ok(pid) = i32::try_from(pid) else {
            return true;
        };
        // SAFETY: signal 0 only asks whether the process exists
        let there = unsafe { libc::kill(pid, 0) } == 0;
        there || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{
            CloseHandle, GetLastError, ERROR_ACCESS_DENIED, STILL_ACTIVE,
        };
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        // SAFETY: OpenProcess takes a plain id; the handle it gives is closed below
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            // no such process, or one this user may not look at
            // SAFETY: reads this thread's last error, set by the call above
            return unsafe { GetLastError() } == ERROR_ACCESS_DENIED;
        }
        let mut code = 0u32;
        // SAFETY: the handle is open with the right to ask for its exit code
        let read = unsafe { GetExitCodeProcess(process, &mut code) } != 0;
        // SAFETY: the handle is ours and is not used after this
        unsafe { CloseHandle(process) };
        // a process that has ended keeps its id while a handle to it is open; its exit code then says so
        !read || code == STILL_ACTIVE as u32
    }
}

/// A Windows job object: the processes in it end together, when it is asked to or when its last handle closes (the
/// app quitting, or ended from Task Manager, or crashing). Windows has no process groups to signal; a process in a
/// job takes it to everything it starts from then on, so a terminal's client and what the client started, or the
/// kernel and its git, can be ended as one.
#[cfg(windows)]
pub struct Job(windows_sys::Win32::Foundation::HANDLE);

// SAFETY: a job object's handle may be used from any thread
#[cfg(windows)]
unsafe impl Send for Job {}
// SAFETY: the calls made on it take the handle by value and synchronise inside the system
#[cfg(windows)]
unsafe impl Sync for Job {}

#[cfg(windows)]
impl Job {
    /// A job of this app's alone, which ends what is in it when its handle closes.
    pub fn new() -> std::io::Result<Self> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        // SAFETY: no security attributes and no name: a job no other process can open
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let job = Job(handle);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the structure is the one this information class takes, and its size is given
        let set = unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        };
        if set == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(job)
    }

    /// Puts a process that runs, by its handle, in the job: what it starts from now on is in it too. What it started
    /// before is not, so this comes right after the start.
    pub fn assign(&self, process: std::os::windows::io::RawHandle) -> std::io::Result<()> {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        // SAFETY: the job's handle is open; the process handle is the caller's, open while this runs
        if unsafe { AssignProcessToJobObject(self.0, process.cast()) } == 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(())
    }

    /// Puts a child of this process in the job.
    pub fn assign_child(&self, child: &std::process::Child) -> std::io::Result<()> {
        use std::os::windows::io::AsRawHandle;
        self.assign(child.as_raw_handle())
    }

    /// Ends every process in the job now, with this exit code. False when the system refused.
    pub fn terminate(&self, code: u32) -> bool {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        // SAFETY: the job's handle is open
        unsafe { TerminateJobObject(self.0, code) != 0 }
    }

    /// How many processes are in the job now; none where the system does not say.
    pub fn running(&self) -> Option<u32> {
        use windows_sys::Win32::System::JobObjects::{
            JobObjectBasicAccountingInformation, QueryInformationJobObject,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
        };
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: the structure is the one this information class fills, and its size is given
        let read = unsafe {
            QueryInformationJobObject(
                self.0,
                JobObjectBasicAccountingInformation,
                (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                std::ptr::null_mut(),
            )
        };
        (read != 0).then_some(info.ActiveProcesses)
    }
}

#[cfg(windows)]
impl Drop for Job {
    /// Closing the last handle ends what is still in the job.
    fn drop(&mut self) {
        // SAFETY: the handle is this job's own and is not used after this
        unsafe { windows_sys::Win32::Foundation::CloseHandle(self.0) };
    }
}

/// A child put in a job of its own right after it started, so that it ends with everything it started: when the app
/// stops it, and on Windows also when the app ends any other way. Elsewhere the child is only held: what it started
/// ends as the platform's own process groups have it.
pub struct Owned {
    pub child: std::process::Child,
    #[cfg(windows)]
    job: Option<Job>,
}

impl Owned {
    /// Takes a child that has just started. On Windows it goes into a job of its own; where that fails (the system
    /// refuses a job), it is ended alone later, as it was before jobs.
    pub fn new(child: std::process::Child) -> Self {
        #[cfg(windows)]
        {
            let job = Job::new().and_then(|job| job.assign_child(&child).map(|()| job));
            if let Err(e) = &job {
                log::warn!(
                    "process {} is not in a job of its own: {e}; only it ends when it is stopped",
                    child.id()
                );
            }
            Owned {
                child,
                job: job.ok(),
            }
        }
        #[cfg(not(windows))]
        {
            Owned { child }
        }
    }

    /// Ends the child and, on Windows, everything it started; then waits for it.
    pub fn stop(&mut self) {
        #[cfg(windows)]
        if let Some(job) = &self.job {
            if job.terminate(1) {
                let _ = self.child.wait();
                return;
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// What ends a child tokio started with everything the child started, when it is dropped: on Windows a job of its
/// own, put around the child right after its start; elsewhere nothing (the child's own `kill_on_drop` and process
/// groups do it there). Kept beside the child for as long as the child may run.
pub struct Tree {
    #[cfg(windows)]
    _job: Option<Job>,
}

impl Tree {
    pub fn of(child: &tokio::process::Child) -> Self {
        #[cfg(windows)]
        {
            let job = child.raw_handle().and_then(|handle| {
                Job::new()
                    .and_then(|job| job.assign(handle).map(|()| job))
                    .inspect_err(|e| log::warn!("a client's run is not in a job: {e}"))
                    .ok()
            });
            Tree { _job: job }
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Tree {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn this_process_runs_and_an_ended_child_does_not() {
        assert!(alive(std::process::id()));
        let mut child = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/d", "/c", "exit 0"]);
            c
        } else {
            Command::new("true")
        };
        let mut child = no_window(&mut child).spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        // reaped: the id is free (and not reused this soon)
        drop(child);
        assert!(!alive(pid));
    }

    /// A child stopped through its job ends with what it started: here cmd and the `ping` it starts, which would
    /// otherwise run for a minute.
    #[cfg(windows)]
    #[test]
    fn stopping_a_child_in_its_job_ends_what_it_started() {
        use std::time::{Duration, Instant};
        let mut cmd = Command::new("cmd");
        cmd.args(["/d", "/c", "ping -n 60 127.0.0.1 >NUL"]);
        let mut owned = Owned::new(no_window(&mut cmd).spawn().unwrap());
        let job = owned
            .job
            .as_ref()
            .expect("the child is in a job of its own");
        // cmd starts ping, which is in the job with it: two at the least where a console host of its own is not counted
        let deadline = Instant::now() + Duration::from_secs(30);
        while job.running().unwrap_or(0) < 2 {
            assert!(
                Instant::now() < deadline,
                "ping never started ({:?})",
                job.running()
            );
            std::thread::sleep(Duration::from_millis(100));
        }
        owned.stop();
        let job = owned.job.as_ref().unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while job.running() != Some(0) {
            assert!(Instant::now() < deadline, "something outlived the stop");
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// A job's processes end when its last handle closes: what the app started does not outlive it, however it ends.
    #[cfg(windows)]
    #[test]
    fn closing_a_job_ends_what_is_in_it() {
        use std::time::{Duration, Instant};
        let mut cmd = Command::new("cmd");
        cmd.args(["/d", "/c", "ping -n 60 127.0.0.1 >NUL"]);
        let mut child = no_window(&mut cmd).spawn().unwrap();
        let job = Job::new().unwrap();
        job.assign_child(&child).unwrap();
        drop(job);
        let deadline = Instant::now() + Duration::from_secs(10);
        while child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "cmd outlived its job");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

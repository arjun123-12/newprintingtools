<?php

namespace App\Services\Attendance;

use App\Models\Attendance;
use App\Models\AttendanceBreak;
use App\Models\User;
use Carbon\Carbon;
use Illuminate\Contracts\Pagination\LengthAwarePaginator;
use Illuminate\Database\Eloquent\Builder;
use Illuminate\Support\Facades\DB;

class AttendanceService
{
    private const TIMEZONE = 'Australia/Adelaide';

    private function getOpenAttendance(User $user): ?Attendance
    {
        $openSessions = Attendance::where('user_id', $user->id)
            ->whereNull('logout_at')
            ->latest('id')
            ->lockForUpdate()
            ->get();

        $today = Carbon::today(self::TIMEZONE)->toDateString();
        $current = null;
        foreach ($openSessions as $attendance) {
            if ($attendance->date->toDateString() === $today) {
                $current ??= $attendance;
                continue;
            }

            $midnight = Carbon::parse($attendance->date->toDateString(), self::TIMEZONE)->addDay()->utc();
            $lastSeen = $attendance->last_heartbeat_at ?? $attendance->login_at;
            $this->closeAttendance($attendance, $lastSeen->min($midnight)->max($attendance->login_at));
        }

        return $current;
    }

    /**
     * Get currently active/open attendance session for the employee, if any exists.
     * Does NOT automatically create an attendance session.
     */
    public function getCurrentAttendance(User $user): ?Attendance
    {
        return DB::transaction(fn () => $this->getOpenAttendance($user)?->load('activeBreak'));
    }

    /**
     * Explicitly start an attendance session when the employee clicks the attendance Login button.
     * Records server login date and time.
     * Prevents duplicate open sessions.
     */
    public function startAttendanceLogin(User $user, ?string $ip = null, ?string $userAgent = null): Attendance
    {
        return DB::transaction(function () use ($user, $ip, $userAgent) {
            User::whereKey($user->id)->lockForUpdate()->firstOrFail();
            // Check for an existing open attendance
            $attendance = $this->getOpenAttendance($user);

            if ($attendance) {
                if ($attendance->status === Attendance::STATUS_LOGGED_OUT) {
                    $attendance->status = Attendance::STATUS_ACTIVE;
                }
                $attendance->last_heartbeat_at = now();
                $attendance->save();

                return $attendance->load('activeBreak');
            }

            // Create new attendance session for today with Laravel server timestamp
            $attendance = Attendance::create([
                'user_id' => $user->id,
                'date' => Carbon::today(self::TIMEZONE)->toDateString(),
                'login_at' => now(),
                'last_heartbeat_at' => now(),
                'status' => Attendance::STATUS_ACTIVE,
                'active_seconds' => 0,
                'idle_seconds' => 0,
                'break_seconds' => 0,
                'total_duration_seconds' => 0,
                'ip_address' => $ip,
                'user_agent' => $userAgent,
            ]);

            return $attendance->load('activeBreak');
        });
    }

    /**
     * Backward-compatible alias for getOrCreateTodayAttendance (used in existing callers if any).
     */
    public function getOrCreateTodayAttendance(User $user, ?string $ip = null, ?string $userAgent = null): Attendance
    {
        return $this->startAttendanceLogin($user, $ip, $userAgent);
    }

    /**
     * Record a periodic heartbeat (sent once every 60 seconds).
     * Only increments deltas if an open attendance session exists.
     */
    public function recordHeartbeat(
        User $user,
        int $activeSecondsDelta = 0,
        int $idleSecondsDelta = 0,
        ?string $status = null
    ): ?Attendance {
        return DB::transaction(function () use ($user, $activeSecondsDelta, $idleSecondsDelta, $status) {
            $attendance = $this->getOpenAttendance($user);

            if (!$attendance) {
                // If attendance is closed/logged out, heartbeat does not recreate it
                return null;
            }

            // Bound deltas safely to prevent tampered payloads
            $safeActiveDelta = min(max(0, $activeSecondsDelta), 120);
            $safeIdleDelta = min(max(0, $idleSecondsDelta), 120);

            // Check if user is currently on an active break
            $hasActiveBreak = $attendance->activeBreak()->exists();

            if ($hasActiveBreak) {
                // Pause activity accumulation while on break
                $attendance->status = Attendance::STATUS_ON_BREAK;
            } else {
                $attendance->active_seconds += $safeActiveDelta;
                $attendance->idle_seconds += $safeIdleDelta;
                $attendance->total_duration_seconds = (int) ($attendance->active_seconds + $attendance->idle_seconds);

                if ($status && in_array($status, [Attendance::STATUS_ACTIVE, Attendance::STATUS_IDLE], true)) {
                    $attendance->status = $status;
                }
            }

            $attendance->last_heartbeat_at = now();
            $attendance->save();

            return $attendance->load('activeBreak');
        });
    }

    /**
     * Update attendance activity status immediately (e.g. active <-> idle).
     */
    public function updateStatus(User $user, string $status): ?Attendance
    {
        if (!in_array($status, [Attendance::STATUS_ACTIVE, Attendance::STATUS_IDLE], true)) {
            throw new \InvalidArgumentException("Invalid attendance status: {$status}");
        }

        return DB::transaction(function () use ($user, $status) {
            $attendance = $this->getOpenAttendance($user);

            if (!$attendance) {
                return null;
            }

            // Do not override break status directly with active/idle without ending break
            if ($attendance->activeBreak()->exists()) {
                return $attendance->load('activeBreak');
            }

            $attendance->status = $status;
            $attendance->last_heartbeat_at = now();
            $attendance->save();

            return $attendance->load('activeBreak');
        });
    }

    /**
     * Start a break for the employee.
     */
    public function startBreak(User $user): AttendanceBreak
    {
        return DB::transaction(function () use ($user) {
            $attendance = $this->getOpenAttendance($user);

            if (!$attendance) {
                throw new \RuntimeException('No active attendance session found to start a break.');
            }

            // If an active break is already running, return it
            $existingBreak = AttendanceBreak::where('attendance_id', $attendance->id)
                ->whereNull('ended_at')
                ->first();

            if ($existingBreak) {
                $attendance->status = Attendance::STATUS_ON_BREAK;
                $attendance->last_heartbeat_at = now();
                $attendance->save();
                return $existingBreak;
            }

            $attendanceBreak = AttendanceBreak::create([
                'attendance_id' => $attendance->id,
                'started_at' => now(),
            ]);

            $attendance->status = Attendance::STATUS_ON_BREAK;
            $attendance->last_heartbeat_at = now();
            $attendance->save();

            return $attendanceBreak;
        });
    }

    /**
     * End the current break for the employee and resume active tracking.
     */
    public function endBreak(User $user): Attendance
    {
        return DB::transaction(function () use ($user) {
            $attendance = $this->getOpenAttendance($user);

            if (!$attendance) {
                throw new \RuntimeException('No active attendance session found.');
            }

            $openBreaks = AttendanceBreak::where('attendance_id', $attendance->id)
                ->whereNull('ended_at')
                ->get();

            $now = now();
            $totalNewBreakSeconds = 0;

            foreach ($openBreaks as $break) {
                $duration = $break->elapsedSecondsAt($now);
                $break->ended_at = $now;
                $break->duration_seconds = $duration;
                $break->save();
                $totalNewBreakSeconds += $duration;
            }

            $attendance->break_seconds += $totalNewBreakSeconds;
            $attendance->status = Attendance::STATUS_ACTIVE;
            $attendance->last_heartbeat_at = $now;
            $attendance->save();

            return $attendance->load('activeBreak');
        });
    }

    /**
     * Safely close the attendance session when the employee clicks attendance Logout.
     * Records logout time and finalizes session duration, idle duration, break duration, and working hours.
     * Does NOT affect account authentication.
     */
    public function logout(User $user): ?Attendance
    {
        return DB::transaction(function () use ($user) {
            $attendance = $this->getOpenAttendance($user);

            if (!$attendance) {
                return null;
            }

            $this->closeAttendance($attendance, now());

            return $attendance;
        });
    }

    private function closeAttendance(Attendance $attendance, Carbon $now): void
    {
        // Close any open break cleanly
        $openBreaks = AttendanceBreak::where('attendance_id', $attendance->id)
            ->whereNull('ended_at')
            ->get();

        foreach ($openBreaks as $break) {
            $duration = $break->elapsedSecondsAt($now);
            $break->ended_at = $now;
            $break->duration_seconds = $duration;
            $break->save();
            $attendance->break_seconds += $duration;
        }

        $attendance->logout_at = $now;
        $attendance->status = Attendance::STATUS_LOGGED_OUT;
        $attendance->last_heartbeat_at = $now;
        $attendance->total_duration_seconds = (int) ($attendance->active_seconds + $attendance->idle_seconds);
        $attendance->save();
    }

    /**
     * Query attendances for admin dashboard with filtering and pagination.
     */
    public function getAdminAttendances(array $filters = []): LengthAwarePaginator
    {
        $query = Attendance::with(['user:id,name,email,role,is_super_admin', 'activeBreak', 'breaks'])
            ->orderBy('date', 'desc')
            ->orderBy('login_at', 'desc');

        // Filter by employee search (name or email)
        if (!empty($filters['search'])) {
            $search = trim($filters['search']);
            $query->whereHas('user', function (Builder $q) use ($search) {
                $q->where('name', 'like', "%{$search}%")
                    ->orWhere('email', 'like', "%{$search}%");
            });
        }

        // Filter by specific date or date range
        if (!empty($filters['date'])) {
            $query->where('date', $filters['date']);
        } elseif (!empty($filters['from_date']) && !empty($filters['to_date'])) {
            $query->whereBetween('date', [$filters['from_date'], $filters['to_date']]);
        } elseif (!empty($filters['from_date'])) {
            $query->where('date', '>=', $filters['from_date']);
        } elseif (!empty($filters['to_date'])) {
            $query->where('date', '<=', $filters['to_date']);
        }

        // Filter by status (including disconnected)
        if (!empty($filters['status'])) {
            $status = $filters['status'];
            $staleThreshold = now()->subSeconds(150);

            if ($status === 'disconnected') {
                $query->whereNull('logout_at')
                    ->whereNotIn('status', [Attendance::STATUS_ON_BREAK, Attendance::STATUS_LOGGED_OUT])
                    ->where(function ($q) use ($staleThreshold) {
                        $q->whereNull('last_heartbeat_at')
                            ->orWhere('last_heartbeat_at', '<', $staleThreshold);
                    });
            } elseif ($status === Attendance::STATUS_LOGGED_OUT) {
                $query->where(function ($q) {
                    $q->whereNotNull('logout_at')
                        ->orWhere('status', Attendance::STATUS_LOGGED_OUT);
                });
            } elseif ($status === Attendance::STATUS_ON_BREAK) {
                $query->whereNull('logout_at')
                    ->where('status', Attendance::STATUS_ON_BREAK);
            } elseif ($status === Attendance::STATUS_IDLE) {
                $query->whereNull('logout_at')
                    ->where('status', Attendance::STATUS_IDLE)
                    ->where('last_heartbeat_at', '>=', $staleThreshold);
            } elseif ($status === Attendance::STATUS_ACTIVE) {
                $query->whereNull('logout_at')
                    ->where('status', Attendance::STATUS_ACTIVE)
                    ->where('last_heartbeat_at', '>=', $staleThreshold);
            }
        }

        $perPage = min(max(5, (int) ($filters['per_page'] ?? 15)), 100);

        $now = now();

        return $query->paginate($perPage)->through(function (Attendance $attendance) use ($now) {
            $completedSeconds = 0;
            $runningSeconds = 0;
            foreach ($attendance->breaks as $break) {
                if ($break->ended_at) {
                    $completedSeconds += $break->elapsedSecondsAt($break->ended_at);
                } elseif (!$attendance->logout_at) {
                    $runningSeconds += $break->elapsedSecondsAt($now);
                }
            }

            $attendance->break_seconds = max($attendance->break_seconds, $completedSeconds) + $runningSeconds;

            return $attendance->makeHidden('breaks');
        });
    }

    public function employeeDays(string $month, ?int $employeeId): array
    {
        $staff = User::where('role', User::ROLE_STAFF)
            ->orderByDesc('is_active')->orderBy('name')->orderBy('id')
            ->get(['id', 'name', 'email', 'is_active']);
        $employee = $employeeId === null ? $staff->first() : $staff->firstWhere('id', $employeeId);
        abort_if($employeeId !== null && !$employee, 404);
        $report = ['employees' => $staff, 'employee_id' => $employee?->id, 'month' => $month, 'days' => []];
        if (!$employee) return $report;

        $start = Carbon::createFromFormat('!Y-m', $month, self::TIMEZONE);
        $now = now(self::TIMEZONE);
        $end = $start->copy()->endOfMonth()->min($now)->copy()->startOfDay();
        $sessions = Attendance::with('breaks')->where('user_id', $employee->id)
            ->whereBetween('date', [$start->toDateString(), $end->toDateString()])
            ->orderBy('login_at')->orderBy('id')->get()
            ->groupBy(fn (Attendance $row) => $row->date->toDateString());

        for ($day = $end->copy(); $day->gte($start); $day->subDay()) {
            $date = $day->toDateString();
            $rows = $sessions->get($date, collect());
            $cutoff = $day->copy()->addDay()->min($now);
            $breaks = 0;
            foreach ($rows as $row) {
                $completed = $running = 0;
                foreach ($row->breaks as $break) {
                    if ($break->ended_at) {
                        $completed += $break->elapsedSecondsAt($break->ended_at);
                    } elseif (!$row->logout_at) {
                        $running += $break->elapsedSecondsAt($cutoff);
                    }
                }
                $breaks += max($row->break_seconds, $completed) + $running;
            }
            $report['days'][] = [
                'date' => $date,
                'sessions' => $rows->count(),
                'login_at' => $rows->first()?->login_at,
                'logout_at' => $rows->last()?->logout_at,
                'status' => $rows->last()?->effective_status ?? 'no_record',
                'active_seconds' => $rows->sum('active_seconds'),
                'idle_seconds' => $rows->sum('idle_seconds'),
                'working_seconds' => $rows->sum('working_seconds'),
                'break_seconds' => $breaks,
            ];
        }
        return $report;
    }

    /**
     * Get aggregate statistics for the admin dashboard (e.g. today's metrics).
     */
    public function getSummaryStats(?string $date = null): array
    {
        $targetDate = $date ?: Carbon::today(self::TIMEZONE)->toDateString();
        $staleThreshold = now()->subSeconds(150);

        $todayAttendances = Attendance::where('date', $targetDate)->latest('id')->get();
        $latestSessions = $todayAttendances->unique('user_id')->keyBy('user_id');
        $staffStatuses = User::where('role', User::ROLE_STAFF)
            ->where('is_active', true)
            ->orderBy('name')
            ->get(['id', 'name', 'email'])
            ->map(function (User $staff) use ($latestSessions) {
                $session = $latestSessions->get($staff->id);

                return [
                    'id' => $staff->id,
                    'name' => $staff->name,
                    'email' => $staff->email,
                    'status' => $session?->effective_status ?? 'not_logged_in',
                    'login_at' => $session?->login_at,
                    'logout_at' => $session?->logout_at,
                ];
            });

        $activeCount = 0;
        $idleCount = 0;
        $onBreakCount = 0;
        $disconnectedCount = 0;
        $loggedOutCount = 0;
        $totalWorkingSeconds = 0;

        foreach ($todayAttendances as $att) {
            $totalWorkingSeconds += ($att->active_seconds + $att->idle_seconds);

            if ($att->logout_at !== null || $att->status === Attendance::STATUS_LOGGED_OUT) {
                $loggedOutCount++;
            } elseif ($att->status === Attendance::STATUS_ON_BREAK) {
                $onBreakCount++;
            } elseif (!$att->last_heartbeat_at || $att->last_heartbeat_at < $staleThreshold) {
                $disconnectedCount++;
            } elseif ($att->status === Attendance::STATUS_IDLE) {
                $idleCount++;
            } else {
                $activeCount++;
            }
        }

        return [
            'date' => $targetDate,
            'total_sessions' => $todayAttendances->count(),
            'active_count' => $activeCount,
            'idle_count' => $idleCount,
            'on_break_count' => $onBreakCount,
            'disconnected_count' => $disconnectedCount,
            'logged_out_count' => $loggedOutCount,
            'total_working_seconds' => $totalWorkingSeconds,
            'staff_statuses' => $staffStatuses,
        ];
    }
}

<?php

namespace Tests\Feature;

use App\Models\Attendance;
use App\Models\User;
use Illuminate\Foundation\Testing\DatabaseTransactions;
use Laravel\Sanctum\Sanctum;
use Tests\TestCase;

class EmployeeDaysTest extends TestCase
{
    use DatabaseTransactions;

    private const URL = '/api/v1/admin/attendances/employee-days';

    public function test_employee_and_delegated_admin_cannot_access_daily_reports(): void
    {
        foreach ([User::ROLE_STAFF, User::ROLE_ADMIN] as $role) {
            Sanctum::actingAs(User::factory()->create([
                'role' => $role, 'is_active' => true, 'is_super_admin' => false,
                'permissions' => ['attendance'],
            ]));
            $this->getJson(self::URL.'?month=2026-02')->assertForbidden();
        }
    }

    public function test_super_admin_sees_only_the_selected_employees_days_and_combined_sessions(): void
    {
        $this->travelTo(now('Australia/Adelaide')->setDate(2026, 3, 3)->setTime(13, 0));
        $admin = User::factory()->admin()->create(['is_super_admin' => true, 'is_active' => true]);
        Sanctum::actingAs($admin);
        $staff = User::factory()->count(2)->create(['role' => User::ROLE_STAFF, 'is_active' => true]);
        foreach ([$staff[0], $staff[1]] as $person) {
            $session = Attendance::create([
                'user_id' => $person->id, 'date' => '2026-03-03',
                'login_at' => now()->subHours(4), 'logout_at' => now()->subHours(2),
                'active_seconds' => 3600, 'idle_seconds' => 600, 'break_seconds' => 60,
                'status' => Attendance::STATUS_LOGGED_OUT,
            ]);
            $session->breaks()->create(['started_at' => now()->subHours(3), 'ended_at' => now()->subHours(3)->addMinute()]);
        }
        $open = Attendance::create([
            'user_id' => $staff[0]->id, 'date' => '2026-03-03', 'login_at' => now()->subHour(),
            'active_seconds' => 1800, 'idle_seconds' => 300, 'status' => Attendance::STATUS_ON_BREAK,
        ]);
        $open->breaks()->create(['started_at' => now()->subMinutes(5)]);
        $url = self::URL.'?employee_id='.$staff[0]->id.'&month=';
        $this->getJson($url.'2026-03')->assertOk()->assertJsonCount(3, 'data.days')
            ->assertJsonPath('data.days.0.date', '2026-03-03')
            ->assertJsonPath('data.days.0.sessions', 2)
            ->assertJsonPath('data.days.0.working_seconds', 6300)
            ->assertJsonPath('data.days.0.break_seconds', 360)
            ->assertJsonPath('data.days.0.logout_at', null)
            ->assertJsonPath('data.days.0.status', 'on_break')
            ->assertJsonPath('data.days.1.status', 'no_record');
        $this->getJson($url.'2026-02')->assertOk()->assertJsonCount(28, 'data.days');
        $this->getJson($url.'2026-04')->assertUnprocessable();
        $this->getJson(self::URL.'?month=2026-03&employee_id='.$admin->id)->assertNotFound();
    }
}

<?php

declare(strict_types=1);

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

// pso_outbox: the transactional outbox of PSO Dispatch, with the columns of every runtime (the Spring starter table).
return new class () extends Migration {
    public function up(): void
    {
        Schema::create('pso_outbox', function (Blueprint $t): void {
            $t->string('id', 128)->primary();
            $t->string('channel', 100);
            $t->string('event_key', 256)->nullable();
            $t->text('envelope');
            $t->timestamp('created_at');
            $t->integer('attempts')->default(0);
            $t->timestamp('next_attempt_at');
            $t->string('last_error', 200)->nullable();
            $t->timestamp('published_at')->nullable();
            $t->timestamp('failed_at')->nullable();
            $t->index('next_attempt_at', 'pso_outbox_pending');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('pso_outbox');
    }
};

# Private job restart and retention

Completed jobs have a private atomic archive.json in their existing UUID job directory.
The archive binds owner, execution type, queue ID, computation type, original source
provenance (including private generation/revision), original creation time, terminal
state and result reference. It contains no bearer, execution credential or original
request body. Redis still contains only the existing origin metadata. The service
must retain both Redis and the existing PE_JOB_ROOT volume across restarts.

A fresh authenticated owner can read a restored job only when the Bee-Queue state
and archived binding agree and all originally used sources remain accessible with
their original private provenance. A succeeded queue record alone cannot grant access.
Restored jobData is an empty object because the request body is deliberately not
archived. Historical results and authorized progress logs retain their existing DTO
fields. Waiting or interrupted jobs cannot execute using an archived owner. Their
original bearer exists only in process memory and is never reconstructed.

Failed jobs retain only a server-defined phase and category. Their existing error
string includes phase, category and a fixed actionable message. Raw exceptions, Axios
configuration, payloads and credentials are never used as DTO or archive error text.
Existing authorized job logs remain available under the same owner/source checks.
Failed archives require the matching failed queue state; success requires succeeded.
Bee-Queue's existing terminal transition serializes updated origin metadata. A second
job.save() is deliberately avoided because addJob.lua returns nil for an existing ID,
and Job._save would replace that ID with null before terminal serialization.

## Existing records

- Legacy scriptInput queue records have no trustworthy server-bound owner.
  They cannot be assigned to the caller or a technical principal.
- Existing origin.version=1 records contain server-bound owner, execution type,
  context ID and, after the work callback, inputs and scripts. Redis success can
  establish that the queue worker finished, but those records do not retain the
  original job creation timestamp or the default computation result URL. The
  progress file binds queue ID/type and logs, and the customized result file binds
  its private directory. Neither provides the complete original terminal binding
  and retention clock used by this reader. No automatic migration is performed.
- Jobs completing with their original live context after this version is installed
  produce an archive from that context. Jobs with a valid archive are recoverable.
  Missing or conflicting origin, archive or queue terminal state remains closed.

## Expiry and cleanup

PE_JOB_HOLD_MS retains its existing default of 302400000 milliseconds. Every restored
read checks the original creation time. The existing minute cleanup also scans UUID
directories for expired archive.json records from previous processes and removes
their entire private directory. Queue records remain under Bee-Queue retention;
without the archive they grant no visibility. Legacy directories without a readable
bound archive cannot be safely aged from the missing original timestamp and are
left untouched. Operators must handle that bounded legacy disk-retention remainder
under their own retention policy. No queue or live service migration is performed.

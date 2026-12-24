# 1. PostgreSQL owns jobs; Redis only delivers them

Status: accepted

**Context.** Jobs lived in Redis lists. A worker crash lost the job, there were no retries, and a job could stay "processing" for ever.

**Decision.** A job is a row in PostgreSQL. State changes are compare-and-set on the job's attempt number, and a claimed job has a lease. Redis carries only a message saying that a job is ready. A scheduler inside the API sends due jobs, including ones whose message was lost.

**Alternatives.** Redis Streams or BullMQ would add a second source of truth, and BullMQ has no maintained Python worker of equal standing. PostgreSQL alone, with `FOR UPDATE SKIP LOCKED`, would work, but gives every worker database credentials. Temporal or SQS were more than this needs.

**Consequences.** Redis can be emptied without losing work. Delivery is at least once, so workers must claim before working. A retry can take up to one scheduler interval (5 s) longer than its delay.

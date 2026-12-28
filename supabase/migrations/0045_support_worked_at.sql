-- When the hourly work was last done. The job itself looks in more often, so work starts soon after Slack access is given.
alter table support_config add column worked_at timestamptz;

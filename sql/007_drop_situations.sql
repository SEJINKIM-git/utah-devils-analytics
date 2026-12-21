-- 007: 상황 센터 테이블 정리 (되돌릴 수 없음 — 반드시 사람이 확인하고 실행한다)
--
-- 상황 센터는 시그널 센터(/signals)로 바뀌었고, 상황 화면·API·콘솔 화면은 코드에서 지웠다.
-- 이 파일은 DB에 남은 상황 관련 객체를 지운다.
--
-- 실행 전 조건
--   1. 상황 코드를 지운 버전이 분석 플랫폼(Vercel)과 콘솔(Streamlit) 양쪽에 배포돼 있다.
--      (그 전에 실행하면 예전 버전의 /api/situations 와 콘솔 상황 화면이 오류를 낸다.)
--   2. 세 테이블이 모두 비어 있다. 한 행이라도 있으면 이 파일은 아무것도 지우지 않고 멈춘다.
--      (2026-12-21 운영 DB 확인: situations 0행, game_decisions 0행, situation_options 는 아래 미리보기로 확인)
--
-- 미리보기 (읽기만):
--   select (select count(*) from situations) situations,
--          (select count(*) from game_decisions) game_decisions,
--          (select count(*) from situation_options) situation_options;
--
-- 지우는 것
--   뷰    : v_decision_stats, v_situation_decisions
--   함수  : console_log_situation, find_similar_cases, calculate_leverage (상황 기록에서만 쓰던 LI 계산)
--   테이블: situation_options, game_decisions, situations (정책·인덱스·트리거 포함)
--   enum  : decision_type, decision_outcome, retrospective_eval, leverage_class, side_type
-- 건드리지 않는 것: players, games, batting_stats, pitching_stats, lineups, ai_reports, console_audit_log 와 그 밖의 모든 것.
-- cascade 를 쓰지 않는다: 여기 적지 않은 객체가 상황 테이블에 기대고 있으면 오류로 멈추고 전부 되돌아간다.

begin;

do $$
declare
  t text;
  n bigint;
begin
  foreach t in array array['situations', 'game_decisions', 'situation_options'] loop
    if to_regclass('public.' || t) is not null then
      execute format('select count(*) from public.%I', t) into n;
      if n > 0 then
        raise exception '% 테이블에 %행이 있습니다. 지우지 않고 멈춥니다. 내용을 확인하고 백업한 뒤 다시 결정하세요.', t, n;
      end if;
    end if;
  end loop;
end $$;

drop view if exists public.v_decision_stats;
drop view if exists public.v_situation_decisions;

do $$
declare
  f record;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname = 'public' and p.proname in ('console_log_situation', 'find_similar_cases', 'calculate_leverage')
  loop
    execute format('drop function %s', f.sig);
  end loop;
end $$;

drop table if exists public.situation_options;
drop table if exists public.game_decisions;
drop table if exists public.situations;

drop type if exists public.side_type;
drop type if exists public.decision_type;
drop type if exists public.decision_outcome;
drop type if exists public.retrospective_eval;
drop type if exists public.leverage_class;

commit;

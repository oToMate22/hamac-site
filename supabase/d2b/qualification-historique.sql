-- Lot D2-B : qualification de l'historique (43 demandes). À n'exécuter qu'après validation.
-- Source : audit D2 du 01/12/2026 (docs/audit-d2-fiabilite-donnees-hamac.md, §3).
-- Les tests envoyés depuis otomateagency.com, otomate.bar et example.com sont déjà exclus par la règle
-- de la migration : ils ne figurent pas ici. Non inclus, en attente de décision Hamac :
--   internes @hamacpatrimoine.com : b51f4455, bec692b3, 9f45cc67, 8860520d
--   à confirmer : 957622c8, f311e022, b937ad85
-- Idempotent. Annuler une ligne : delete from public.submission_flags where source_table = … and row_id = …;

begin;

insert into public.submission_flags (source_table, row_id, flag, reason) values
  ('leads', '408edff5-649b-42e9-bf0f-5db9a91ef455', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 29/10/2026
  ('leads', 'c7453d5d-34f7-43a6-885d-e52ef78e19bb', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 04/11/2026
  ('leads', '43676f2b-7b35-4ee4-805b-b302a41bb7a8', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 05/11/2026
  ('leads', '1f8a1be3-1bc1-4abe-85b2-f059420be1cc', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 07/11/2026
  ('offmarket_submissions', '89f3703e-7bde-4c9d-b554-327a475b95b8', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 07/11/2026
  ('leads', '0c6fa39e-efd6-4562-9202-5e39db5a1c70', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 11/11/2026
  ('leads', '079efbbb-0c13-4d5c-9adc-5638cb92c217', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 12/11/2026
  ('offmarket_submissions', 'a7d813e0-2183-4f25-8185-5a346a232508', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 12/11/2026
  ('leads', 'df71b0fb-5688-459d-aaf9-f2f8d58ab01e', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 12/11/2026
  ('leads', 'b5cf15d3-55f1-4445-860f-d458656d366d', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('offmarket_submissions', '63cf6551-2e77-45c0-b976-e37c706ea76a', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('leads', '27225a8a-ebef-47f9-aae2-cddf489c0599', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('offmarket_submissions', '278202c8-f1d4-4509-98df-bff509c35063', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('leads', 'f2e7be33-f796-42b7-8f23-db8989fda937', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('offmarket_submissions', '1620123b-af5d-493b-ba5c-90bfe57269d9', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('leads', 'e376376e-e9a5-4f3e-b106-df708da941d7', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('leads', '2b029b55-3456-4600-9c3e-e278e3ea4a19', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('offmarket_submissions', '5dc1b39d-3589-4ad3-bd32-6346aa3dfe9e', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('leads', '2a4b57cd-4d60-4932-b074-11540398d1cd', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('leads', 'ca952dd8-6efe-4152-ae43-fe676b606945', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('leads', 'acc33a79-29ad-45ca-b19d-33ad19f58e58', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('offmarket_submissions', 'f30b340c-e39f-41c1-be29-63ffcaeada78', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('leads', 'ec4d947e-e796-407f-a067-c6ac52aa6010', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 14/11/2026
  ('leads', '2173cdbe-63da-43b2-af8b-fc4aac4b163d', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('leads', 'c26b05c9-e033-4955-add1-e6bcc4e8b5c5', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('offmarket_submissions', '6d020666-5153-4329-ab1e-4a7d9e3cab75', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('leads', '54507e32-6aba-4c2f-8291-f11bb8583206', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('offmarket_submissions', '5cd0b68f-948b-4445-8e8c-ffb15b43116c', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('leads', 'a3be6c19-d929-4c0f-a46c-40d567a25dc6', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('leads', '111b98fb-8890-4ad9-bbe0-613cd96d9d6a', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('offmarket_submissions', '5819b733-58fa-48bd-8002-2044d9fae0f5', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('leads', 'a494b2a8-c0c1-47ab-9e2a-b8b49f903c70', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('leads', '8606e824-e0b3-40d7-90a4-742eb5b20335', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 15/11/2026
  ('leads', 'ee6d5d19-b26d-48e6-b5f1-1762e177ebd6', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 16/11/2026
  ('leads', '4394513d-431d-4d02-996d-d6796e8612e2', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 16/11/2026
  ('offmarket_submissions', '8d0f952a-886b-4391-affa-699e664ac74a', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 16/11/2026
  ('leads', '045e3ee8-49de-44c5-a112-3ae7e07772c2', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 16/11/2026
  ('offmarket_submissions', 'fbfc7f84-7fd1-4ea0-9611-6c6e1ba6d0f1', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 16/11/2026
  ('leads', 'bdfc3eaf-7867-4eb8-99fb-ef5d4f7e0a18', 'spam', 'spam : robot écrivant directement dans l''API, avant la fermeture du 17/11/2026'),  -- 16/11/2026
  ('leads', 'bcef7d9d-7b3b-41fd-acb8-7cc4c0e13e18', 'test', 'test : adresse de test hors domaines OTOMATE'),  -- 28/04/2026
  ('leads', 'a88cfee1-24b4-4961-8b62-389ded05f7e8', 'test', 'test : adresse de test hors domaines OTOMATE'),  -- 20/05/2026
  ('leads', 'f5c52095-be31-44ba-8950-20fbf47faec2', 'test', 'test : adresse de test hors domaines OTOMATE'),  -- 05/06/2026
  ('estimation_submissions', '31f49b85-09f1-44f2-bc44-dbf700bba70f', 'test', 'test : adresse de test hors domaines OTOMATE')  -- 16/06/2026
on conflict (source_table, row_id) do nothing;

-- Contrôle : 43 attendues
select flag, count(*) from public.submission_flags group by flag order by flag;

commit;

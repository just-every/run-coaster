-- The standalone door can authorize preparation at policy revision zero.
-- Materialize its row so Coaster can fence that revision on native writes.
INSERT INTO agent_door_state(id) VALUES (1)
ON CONFLICT(id) DO NOTHING;

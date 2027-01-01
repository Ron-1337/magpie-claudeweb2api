package main

import (
	"context"
	"crypto/sha256"
	"sync"
	"time"
)

const conversationTTL = 30 * time.Minute
const maxConversations = 16
const maxConversationNodes = 64

type conversationNode struct {
	historyLength int
	historyHash   [32]byte
	assistantUUID string
}

type conversation struct {
	uuid, parent, model    string
	contextKey, requestKey string
	turnKey                string
	historyLength          int
	historyHash            [32]byte
	nodes                  []conversationNode
	used                   time.Time
}

func (s *conversation) findNode(baseLen int, history []string) (string, bool) {
	if baseLen <= 0 || baseLen > len(history) {
		return "", false
	}
	want := historyHash(history[:baseLen])
	for i := len(s.nodes) - 1; i >= 0; i-- {
		n := s.nodes[i]
		if n.historyLength == baseLen && n.historyHash == want {
			return n.assistantUUID, true
		}
	}
	return "", false
}

func (s *conversation) recordNode(baseLen int, history []string, assistantUUID string) {
	if len(history) == 0 || assistantUUID == "" {
		return
	}
	kept := s.nodes[:0]
	for _, n := range s.nodes {
		if baseLen > 0 && n.historyLength > baseLen {
			continue
		}
		if n.historyLength >= len(history) {
			continue
		}
		kept = append(kept, n)
	}
	kept = append(kept, conversationNode{
		historyLength: len(history),
		historyHash:   historyHash(history),
		assistantUUID: assistantUUID,
	})
	if len(kept) > maxConversationNodes {
		kept = append([]conversationNode(nil), kept[len(kept)-maxConversationNodes:]...)
	}
	s.nodes = kept
}

// Access is serialized by the account guard. No transcript or credentials are
// written to disk; memory and remote conversations are bounded per account.
// Returns the active conversation, parent assistant UUID (if continuing/rewinding),
// and whether delta_prompt should be sent instead of full prompt.
func (c *client) conversation(ctx context.Context, p completion) (*conversation, string, bool, error) {
	id, model := p.ConversationID, p.Model
	var parentUUID string
	useDelta := false
	for key, state := range c.conversations {
		if time.Since(state.used) >= conversationTTL {
			delete(c.conversations, key)
			c.delete(state.uuid)
			continue
		}
		if key != id {
			continue
		}
		if state.model != model || state.contextKey != p.ContextKey || p.BaseHistoryLength < 0 {
			delete(c.conversations, key)
			c.delete(state.uuid)
			continue
		}
		if p.BaseHistoryLength > 0 && p.DeltaPrompt != "" {
			if matchedParent, ok := state.findNode(p.BaseHistoryLength, p.History); ok {
				parentUUID = matchedParent
				useDelta = true
			} else {
				delete(c.conversations, key)
				c.delete(state.uuid)
			}
			continue
		}
		if !historyExtends(state, p.History) {
			delete(c.conversations, key)
			c.delete(state.uuid)
		} else {
			parentUUID = state.parent
		}
	}
	if state := c.conversations[id]; state != nil {
		return state, parentUUID, useDelta, nil
	}
	if len(c.conversations) >= maxConversations {
		var oldestKey string
		var oldest *conversation
		for key, state := range c.conversations {
			if oldest == nil || state.used.Before(oldest.used) {
				oldestKey, oldest = key, state
			}
		}
		delete(c.conversations, oldestKey)
		c.delete(oldest.uuid)
	}
	uuid, err := c.create(ctx)
	if err != nil {
		return nil, "", false, err
	}
	state := &conversation{uuid: uuid, model: model, contextKey: p.ContextKey, used: time.Now()}
	c.conversations[id] = state
	return state, "", false, nil
}

func historyExtends(previous *conversation, next []string) bool {
	if previous.historyLength == 0 || len(next) == 0 {
		return true
	}
	if len(next) < previous.historyLength {
		return false
	}
	return historyHash(next[:previous.historyLength]) == previous.historyHash
}

func historyHash(items []string) [32]byte {
	hash := sha256.New()
	for _, item := range items {
		_, _ = hash.Write([]byte(item))
		_, _ = hash.Write([]byte{0})
	}
	var sum [32]byte
	copy(sum[:], hash.Sum(nil))
	return sum
}

func (c *client) forgetConversation(id string, state *conversation) {
	if c.conversations[id] == state {
		delete(c.conversations, id)
	}
	c.delete(state.uuid)
}

func (c *client) discard(ctx context.Context, p completion) error {
	select {
	case c.guard.slot <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer func() { <-c.guard.slot }()
	if state := c.conversations[p.ConversationID]; state != nil && state.turnKey == p.TurnKey {
		c.forgetConversation(p.ConversationID, state)
	}
	return nil
}

// Shutdown cleanup shares one deadline; a stalled upstream cannot turn
// uninstall into an unbounded wait across many retained conversations.
func closeClients(clients []*client) {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	var work sync.WaitGroup
	jobs := make(chan func())
	for i := 0; i < 8; i++ {
		work.Add(1)
		go func() {
			defer work.Done()
			for job := range jobs {
				job()
			}
		}()
	}
	for _, c := range clients {
		for _, state := range c.conversations {
			select {
			case jobs <- func() { c.deleteWithContext(ctx, state.uuid) }:
			case <-ctx.Done():
			}
		}
		clear(c.conversations)
	}
	close(jobs)
	work.Wait()
	for _, c := range clients {
		c.http.CloseIdleConnections()
	}
}
